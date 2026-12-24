import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  adminAuditEvent,
  SHARED_PASSWORD_ACTOR,
  hostCheckOf,
} from "../../accounts/admin-audit.js";
import { fail, emailAddress } from "../../accounts/input.mjs";

const INVITES = "entryway:invites";
const RESERVATIONS = "entryway:invite-reservations";
/** Has an entry for each account that may not be given new codes. */
const DISABLED_ACCOUNTS = "entryway:invites-disabled";
const MAX_USES = 1000;
const MAX_CODES_PER_ACCOUNT = 100;
const MAX_ACCOUNTS = 100;
const MAX_CODES_PER_CALL = 1000;
/** How many codes bound to one PDS may be there that nobody has used, when a
 * caller limited to that PDS adds some. Disabled ones count: every reader of
 * codes still reads their rows. */
const MAX_UNUSED_CODES_PER_HOST = 10_000;
const MAX_LIST_PAGE = 500;
const CURSOR_PATTERN = /^\d{1,15}_[0-9a-f]{64}$/;
/** What each order of the list counts, highest first. */
const RANKS = {
  recent: ({ createdAt }) => Date.parse(createdAt),
  usage: ({ uses }) => uses.length,
};

const integerBetween = (value, low, high) =>
  Number.isInteger(value) && value >= low && value <= high;

// PostgreSQL text cannot hold NUL, so no code has one.
const canBeCode = (code) => typeof code === "string" && !code.includes("\0");

const readInvite = async (db, code) =>
  canBeCode(code) ? await db.get(INVITES, code) : null;

/** The host that a new account with this code belongs on, or null. It only
 * suggests a placement: `reserveInvite` decides whether the code admits. */
export async function readInviteHost(db, code) {
  const invite = await readInvite(db, code);
  return invite && !invite.disabled ? (invite.hostId ?? null) : null;
}

/** The code that an earlier sign-up reserved for this verified email, unless
 * the code was disabled since. A failed sign-up can leave one behind. */
export async function readHeldInviteCode(db, email) {
  const code = (await db.get(RESERVATIONS, email))?.code;
  const invite = await readInvite(db, code);
  return invite && !invite.disabled ? code : undefined;
}

/** An unbound code admits onto any host. A caller that names no host cannot use
 * a bound one. */
const admitsOnto = (invite, hostId) =>
  invite.hostId == null || invite.hostId === hostId;

/** What an account holder sees: the fields of the stock `inviteCode`, and
 * nothing about hosts or administrators. */
const stockInvite = ({
  code,
  available,
  disabled,
  forAccount,
  createdBy,
  createdAt,
  uses,
}) => ({
  code,
  available,
  disabled,
  forAccount,
  createdBy,
  createdAt,
  uses: uses.map(({ usedBy, usedAt }) => ({ usedBy, usedAt })),
});

const adminInvite = (invite) => ({
  ...stockInvite(invite),
  hostId: invite.hostId ?? null,
  remaining: invite.remaining,
  createdByDid: invite.createdByDid ?? null,
  createdByKeyId: invite.createdByKeyId ?? null,
});

/** What a caller of the stock administrator methods sees. */
const gatewayInvite = (invite) => ({
  ...stockInvite(invite),
  hostId: invite.hostId ?? null,
});

/** The place of a code in the list. It becomes a cursor, which travels in
 * URLs, so it holds a digest and never the code. */
const invitePosition = (invite, rankOf) => ({
  rank: rankOf(invite),
  digest: createHash("sha256").update(invite.code).digest("hex"),
});

/** Without a list, every code; with one, only the codes bound to its hosts. */
const isBoundTo = (hostIds, invite) =>
  hostIds === undefined || hostIds.includes(invite.hostId);

const highestFirst = (a, b) =>
  b.rank - a.rank || (a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0);

function parseInviteCursor(cursor) {
  if (typeof cursor !== "string" || !CURSOR_PATTERN.test(cursor))
    fail("InvalidRequest", "Provide the cursor of an earlier page");
  const [rank, digest] = cursor.split("_");
  return { rank: Number(rank), digest };
}

export async function createInvites({ db, config, accounts }) {
  const assertInviteOwner = (owner, hostId) => {
    if (
      !owner ||
      ["deleted", "departed"].includes(owner.status) ||
      (hostId !== null && owner.pdsId !== hostId)
    )
      fail("AccountNotFound", "Account not found");
  };
  /** The row of each named account but `admin`. It may be missing. */
  const readOwners = async (forAccounts) => {
    const owners = new Map();
    for (const name of new Set(forAccounts))
      if (name !== "admin") owners.set(name, await accounts.get(name));
    return owners;
  };
  const assertMayReceiveCodes = async (owners) => {
    const dids = [...owners.values()].map(({ did }) => did);
    if ((await db.getMany(DISABLED_ACCOUNTS, dids)).length)
      fail("InvalidRequest", "Invites are disabled for this account");
  };
  const assertRoomForCodes = async (hostId, added) => {
    const bound = await db.listWhereField(INVITES, ["hostId"], hostId);
    const unused = bound.filter(({ value }) => !value.uses.length).length;
    if (unused + added > MAX_UNUSED_CODES_PER_HOST)
      fail(
        "OperationConflict",
        `A PDS can have ${MAX_UNUSED_CODES_PER_HOST} invite codes that nobody has used, disabled ones included, and this request goes beyond that. Hand out the codes that exist, or ask a fleet administrator, who can create more`,
        409,
      );
  };
  /** `codeCount` codes for each account. A `hostId` binds them to that host.
   * `authority` is the actor, with the checks of a host-scoped one, who must
   * administer that host. `assertOwnerHost` is asked about the host of each
   * account as well, so that one elsewhere is refused as an unknown one is. */
  const createInviteCodes = async ({
    codeCount = 1,
    useCount,
    forAccounts = ["admin"],
    hostId = null,
    assertOwnerHost,
    ...authority
  }) => {
    const { actor } = authority;
    const authorizeHosts = hostCheckOf(authority, "authorizeHosts", "pds");
    if (!integerBetween(useCount, 1, MAX_USES))
      fail("InvalidRequest", "useCount must be between 1 and 1000");
    if (!integerBetween(codeCount, 1, MAX_CODES_PER_ACCOUNT))
      fail("InvalidRequest", "codeCount must be between 1 and 100");
    if (
      !Array.isArray(forAccounts) ||
      !integerBetween(forAccounts.length, 1, MAX_ACCOUNTS)
    )
      fail("InvalidRequest", "forAccounts must name 1 to 100 accounts");
    // An owner that is named again gets codes again, so the entries add up.
    const entriesOf = new Map();
    for (const account of forAccounts)
      entriesOf.set(account, (entriesOf.get(account) ?? 0) + 1);
    if (codeCount * Math.max(...entriesOf.values()) > MAX_CODES_PER_ACCOUNT)
      fail(
        "InvalidRequest",
        "One request can create at most 100 codes for one account",
      );
    if (codeCount * forAccounts.length > MAX_CODES_PER_CALL)
      fail("InvalidRequest", "One request can create at most 1000 codes");
    return await db.transact(async () => {
      await authorizeHosts?.([hostId ?? undefined], "pds");
      const owners = await readOwners(forAccounts);
      for (const owner of owners.values()) assertOwnerHost?.(owner?.pdsId);
      for (const owner of owners.values()) assertInviteOwner(owner, hostId);
      await assertMayReceiveCodes(owners);
      if (authorizeHosts)
        await assertRoomForCodes(hostId, codeCount * forAccounts.length);
      const createdAt = new Date().toISOString();
      const codes = [];
      const entries = [];
      for (const account of forAccounts) {
        const created = Array.from({ length: codeCount }, () => {
          const code = `spike-${randomBytes(12).toString("hex")}`;
          entries.push({
            key: code,
            value: {
              code,
              // Stock invite.available is total capacity; uses records completed claims.
              available: useCount,
              remaining: useCount,
              disabled: false,
              forAccount: account,
              createdBy: "admin",
              createdAt,
              uses: [],
              hostId,
              createdByDid: actor.did,
              createdByRole: actor.role,
              ...(actor.keyId === undefined
                ? {}
                : { createdByKeyId: actor.keyId }),
            },
          });
          return code;
        });
        codes.push({ account, codes: created });
      }
      await db.setMany(INVITES, entries);
      return { codes };
    });
  };
  /** The stock method for one code. */
  const createInviteCode = async (
    { useCount, forAccount = "admin" },
    { actor = SHARED_PASSWORD_ACTOR, ...scope } = {},
  ) => {
    const { codes } = await createInviteCodes({
      ...scope,
      actor,
      useCount,
      forAccounts: [forAccount],
    });
    return { code: codes[0].codes[0] };
  };
  /** Whether administrators can give the account new codes. Its existing codes
   * are not touched. Each change is recorded with its note; a repeat changes
   * something only when it brings another note. */
  const setAccountInvitesDisabled = async ({
    did,
    disabled,
    note,
    ...authority
  }) => {
    const { actor } = authority;
    const change = disabled
      ? "admin-invites-disabled"
      : "admin-invites-enabled";
    const authorize = hostCheckOf(authority, "authorizeChange");
    return await db.transact(async () => {
      const row = await accounts.get(did);
      await authorize?.(change, did, row?.pdsId);
      // The entry of an account that is gone can still be removed: an earlier
      // release associates and retires no PDS while there is one.
      if (!row || (disabled && ["deleted", "departed"].includes(row.status)))
        fail("AccountNotFound", "Account not found", 404);
      const entry = await db.get(DISABLED_ACCOUNTS, did);
      const isChange = disabled
        ? !entry || (note !== undefined && note !== entry.note)
        : Boolean(entry);
      if (!isChange) return {};
      if (disabled)
        await db.set(DISABLED_ACCOUNTS, did, {
          disabled,
          note: note ?? null,
          at: new Date().toISOString(),
          actorDid: actor.did,
          actorRole: actor.role,
          ...(actor.keyId === undefined ? {} : { keyId: actor.keyId }),
        });
      else await db.delete(DISABLED_ACCOUNTS, did);
      await db.set(
        "security:events",
        randomUUID(),
        adminAuditEvent(change, did, actor, { note: note ?? null }),
      );
      return {};
    });
  };
  /** For each account its codes, the code it signed up with, and whether it can
   * be given new ones. With `hostIds`, only codes bound to those hosts: any
   * other can still admit accounts elsewhere. */
  const readInviteFacts = async (dids, { hostIds } = {}) => {
    const facts = new Map(
      dids.map((did) => [did, { invites: [], invitesDisabled: false }]),
    );
    for (const { value } of await db.list(INVITES)) {
      if (!isBoundTo(hostIds, value)) continue;
      facts.get(value.forAccount)?.invites.push(stockInvite(value));
      for (const { usedBy } of value.uses) {
        const user = facts.get(usedBy);
        if (user) user.invitedBy = stockInvite(value);
      }
    }
    for (const { key } of await db.getMany(DISABLED_ACCOUNTS, dids))
      facts.get(key).invitesDisabled = true;
    return facts;
  };
  const getAccountInviteCodes = async (row, { includeUsed = true } = {}) => ({
    codes: (await db.list(INVITES))
      .map(({ value }) => value)
      .filter(
        (c) =>
          c.forAccount === row.did &&
          !c.disabled &&
          (includeUsed || c.remaining > 0),
      )
      .map(stockInvite),
  });
  const pageOfInvites = async (
    { hostIds, limit = 100, cursor, sort = "recent" },
    viewOf,
  ) => {
    if (!Object.hasOwn(RANKS, sort))
      fail("InvalidRequest", "Sort by recent or usage");
    if (!integerBetween(limit, 1, MAX_LIST_PAGE))
      fail("InvalidRequest", "Provide a limit from 1 to 500");
    const after = cursor === undefined ? null : parseInviteCursor(cursor);
    const found = (await db.list(INVITES))
      .map(({ value }) => ({
        value,
        position: invitePosition(value, RANKS[sort]),
      }))
      .filter(
        ({ value, position }) =>
          isBoundTo(hostIds, value) &&
          (after === null || highestFirst(after, position) < 0),
      )
      .sort((a, b) => highestFirst(a.position, b.position));
    const page = found.slice(0, limit);
    const last = page.at(-1)?.position;
    return {
      codes: page.map(({ value }) => viewOf(value)),
      ...(found.length > limit
        ? { cursor: `${last.rank}_${last.digest}` }
        : {}),
    };
  };
  /** Newest first. With `hostIds`, only the codes bound to those hosts. */
  const listInviteCodes = async (query) => pageOfInvites(query, adminInvite);
  /** The stock method, where `sort` can also be `usage`: most used first. */
  const getInviteCodes = async (query) => pageOfInvites(query, gatewayInvite);
  /** Stops the listed codes and every code of the listed accounts. A code that
   * does not exist, or is not bound to one of the given `hostIds`, is passed
   * over without a word, so the answer does not tell whether it exists. */
  const disableInviteCodes = async ({
    codes = [],
    accounts: owners = [],
    hostIds,
    actor,
  }) => {
    if (owners.includes("admin"))
      fail("InvalidRequest", "Codes of admin can only be disabled one by one");
    return await db.transact(async () => {
      const listed = new Set(codes);
      const owned = new Set(owners);
      const candidates = owned.size
        ? await db.list(INVITES)
        : await db.getMany(INVITES, codes.filter(canBeCode));
      const disabledAt = new Date().toISOString();
      await db.setMany(
        INVITES,
        candidates
          .filter(
            ({ key, value }) =>
              (listed.has(key) || owned.has(value.forAccount)) &&
              isBoundTo(hostIds, value) &&
              !value.disabled,
          )
          .map(({ key, value }) => ({
            key,
            value: {
              ...value,
              disabled: true,
              disabledByDid: actor.did,
              disabledByRole: actor.role,
              ...(actor.keyId === undefined
                ? {}
                : { disabledByKeyId: actor.keyId }),
              disabledAt,
            },
          })),
      );
      return {};
    });
  };
  const isReturningDepartedReservation = async (reserved, returningDid) => {
    if (!returningDid || reserved.did !== returningDid) return false;
    if (!accounts.storage?.getByDid) return false;
    const prior = await accounts.storage.getByDid(reserved.did);
    if (prior?.status !== "departed") return false;
    return Boolean(
      await accounts.storage.hasPendingExternalMigration?.(reserved.did),
    );
  };
  const assertExistingReservationValid = async (
    reserved,
    code,
    email,
    hostId,
  ) => {
    if (code && reserved.code !== code)
      fail("InvalidInviteCode", "Signup already reserved another invite");
    const original = await db.get(INVITES, reserved.code);
    if (!original || original.disabled || !admitsOnto(original, hostId))
      fail("InvalidInviteCode", "Invite code is invalid");
    if (
      reserved.did &&
      !(await accounts.storage.listByEmail(email)).some(
        ({ did }) => did === reserved.did,
      )
    )
      fail(
        "InvalidInviteCode",
        "The invitation was already used by another account",
      );
  };
  /** Frees the address from a code that no longer serves it: one that is gone,
   * disabled or bound to another host, held by nothing that can still finish.
   * The caller then goes on as if nothing had been reserved, and an error
   * there rolls the release back. */
  const releaseLeftoverReservation = async (
    reserved,
    code,
    email,
    { hostId, operationId },
  ) => {
    // A completed sign-up consumed the use and recorded its DID.
    if (reserved.did || code === reserved.code) return false;
    if (!code && config.inviteCodeRequired) return false;
    const held = await db.get(INVITES, reserved.code);
    if (held && !held.disabled && admitsOnto(held, hostId)) return false;
    // A reservation commits together with the first dispatch of a sign-up or
    // the acceptance of an arrival, so with neither unfinished it has no owner.
    if (await accounts.storage.hasUnfinishedCreation(email, operationId))
      return false;
    if (held)
      await db.set(INVITES, reserved.code, {
        ...held,
        remaining: held.remaining + 1,
      });
    await db.delete(RESERVATIONS, email);
    return true;
  };
  const handleExistingReservation = async (
    reserved,
    code,
    email,
    { returningDid, ...options },
  ) => {
    if (await isReturningDepartedReservation(reserved, returningDid)) {
      // A departed DID's completed invite reservation belongs to its prior
      // hosting generation; delete it inside the transaction and fall through
      // so any later invite error rolls the delete back.
      await db.delete(RESERVATIONS, email);
      return "cleared";
    }
    if (await releaseLeftoverReservation(reserved, code, email, options))
      return "cleared";
    await assertExistingReservationValid(reserved, code, email, options.hostId);
    // A reconciliation retry has the verified email and recorded assignment,
    // but need not retain or re-present its original invitation secret.
    return "reused";
  };
  const clearStaleReturningReservations = async (
    returningDid,
    currentEmail,
  ) => {
    if (!returningDid || !accounts.storage?.getByDid) return;
    const prior = await accounts.storage.getByDid(returningDid);
    if (prior?.status !== "departed") return;
    if (!(await accounts.storage.hasPendingExternalMigration?.(returningDid)))
      return;
    const staleKeys = (await db.list(RESERVATIONS))
      .filter(
        ({ key, value }) => key !== currentEmail && value?.did === returningDid,
      )
      .map(({ key }) => key);
    if (staleKeys.length > 0) await db.deleteMany(RESERVATIONS, staleKeys);
  };
  /** Spends one use of a code for an account that the same transaction places
   * on `hostId`. `operationId` is the sign-up or arrival that asks. */
  const reserveInvite = async (
    code,
    email,
    { returningDid, hostId, operationId } = {},
  ) =>
    await db.transact(async () => {
      email = emailAddress(email);
      const reserved = await db.get(RESERVATIONS, email);
      if (
        reserved &&
        (await handleExistingReservation(reserved, code, email, {
          returningDid,
          hostId,
          operationId,
        })) === "reused"
      )
        return;
      if (returningDid)
        await clearStaleReturningReservations(returningDid, email);
      if (!code && !config.inviteCodeRequired) return;
      if (!code) fail("InvalidInviteCode", "An invite code is required");
      const row = await readInvite(db, code);
      // One answer for all three, and before the use count is looked at: a
      // refusal must not tell that the code exists for another host.
      if (!row || row.disabled || !admitsOnto(row, hostId))
        fail("InvalidInviteCode", "Invite code is invalid");
      if (row.remaining < 1)
        fail("InvalidInviteCode", "Invite code is exhausted");
      await db.set(INVITES, code, {
        ...row,
        remaining: row.remaining - 1,
      });
      await db.set(RESERVATIONS, email, {
        code,
        email,
        at: new Date(),
      });
    });
  const completeInvite = async (row) =>
    await db.transact(async () => {
      const reserved = await db.get(RESERVATIONS, row.email);
      if (!reserved) return;
      if (reserved.did) {
        if (reserved.did !== row.did)
          fail(
            "InvalidInviteCode",
            "The invitation was already used by another account",
          );
        return;
      }
      const invite = await db.get(INVITES, reserved.code);
      if (!invite)
        fail("InvalidInviteCode", "The reserved invitation could not be found");
      await db.set(INVITES, reserved.code, {
        ...invite,
        uses: [
          ...invite.uses,
          { usedBy: row.did, usedAt: new Date().toISOString() },
        ],
      });
      await db.set(RESERVATIONS, row.email, {
        ...reserved,
        did: row.did,
      });
    });
  return {
    createInviteCode,
    createInviteCodes,
    listInviteCodes,
    getInviteCodes,
    disableInviteCodes,
    setAccountInvitesDisabled,
    readInviteFacts,
    getAccountInviteCodes,
    reserveInvite,
    completeInvite,
  };
}

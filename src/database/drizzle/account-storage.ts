import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import {
  assertAccountShape,
  assertBindingMatchesAccount,
  normalizeEmail,
} from "../../accounts/rules.js";
import { DomainError } from "../../accounts/errors.js";
import type { AccountTransactor } from "../accounts.port.js";
import type {
  AccountRow,
  EmailClaim,
  StoredEmailClaimPurpose,
  BindVerifiedIdentity,
  ExternalMigrationReservation,
  LegacyVerifiedEmail,
  OwnerSession,
} from "../../accounts/types.js";
import type { DatabaseExecutor, StoredRow } from "../executor.js";

// Hosting generation and takedown state belong to the indexed row, never the
// account payload, so a save that started earlier cannot overwrite them.
function withoutIndexedState(account: object) {
  const payload = { ...account } as Record<string, unknown>;
  delete payload.hostingGeneration;
  delete payload.hosting_generation;
  delete payload.takedownRef;
  delete payload.takedown_ref;
  delete payload.takedownSyncPending;
  delete payload.takedown_sync_pending;
  return payload;
}

function parseAccount(
  row: StoredRow<"accounts"> | undefined,
): AccountRow | null {
  if (!row) return null;
  let data: unknown;
  try {
    data = JSON.parse(row.data) as unknown;
  } catch {
    throw new DomainError("SchemaConflict", 500, "Account payload is invalid");
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new DomainError("SchemaConflict", 500, "Account payload is invalid");
  const result = {
    ...withoutIndexedState(data),
    did: row.did,
    email: row.email,
    handle: row.handle,
    pdsId: row.pds_id,
    status: row.status,
    ...(row.takedown_ref !== null ? { takedownRef: row.takedown_ref } : {}),
    ...(row.takedown_sync_pending ? { takedownSyncPending: true } : {}),
  };
  assertAccountShape(result as AccountRow);
  return result as AccountRow;
}
export function translateConstraint(
  error: unknown,
  code: "IdentityConflict" | "EmailNotAvailable" | "HandleNotAvailable",
): never {
  if (error && typeof error === "object") {
    if (
      "code" in error &&
      typeof error.code === "string" &&
      ([
        "SQLITE_CONSTRAINT_UNIQUE",
        "SQLITE_CONSTRAINT_PRIMARYKEY",
        "SQLITE_CONSTRAINT_FOREIGNKEY",
        "SQLITE_CONSTRAINT_CHECK",
      ].includes(error.code) ||
        ["23505", "23503", "23514"].includes(error.code))
    )
      throw new DomainError(code, 409, "Account authority is already reserved");
    if ("cause" in error) return translateConstraint(error.cause, code);
  }
  throw error;
}

export async function assertNoActiveArrival(
  db: DatabaseExecutor,
  email: string,
  did?: string,
  handle?: string,
): Promise<void> {
  const t = db.tables;
  const arrivals = await db.read("arrivals", {
    where: and(
      eq(t.arrivals.active, 1),
      isNotNull(t.arrivals.did_root),
      or(
        eq(sql`lower(${t.arrivals.email})`, normalizeEmail(email)),
        did ? eq(t.arrivals.did, did) : undefined,
        handle
          ? eq(sql`lower(${t.arrivals.handle})`, handle.trim().toLowerCase())
          : undefined,
      ),
    ),
  });
  if (arrivals.some((arrival) => arrival.did === did))
    throw new DomainError(
      "IdentityConflict",
      409,
      "Identity has a pending arrival",
    );
  if (arrivals.some((arrival) => arrival.email === normalizeEmail(email)))
    throw new DomainError(
      "EmailNotAvailable",
      409,
      "Email address is reserved",
    );
  if (arrivals.length > 0)
    throw new DomainError("HandleNotAvailable", 409, "Handle is reserved");
}

// Primary sharing cannot extend a departed reservation to a new DID.
export async function hasForeignDepartedPrimary(
  db: DatabaseExecutor,
  claims: readonly { did: string; purpose: string }[],
  did: string,
): Promise<boolean> {
  const t = db.tables;
  const foreignPrimaryDids = [
    ...new Set(
      claims
        .filter((claim) => claim.did !== did && claim.purpose === "primary")
        .map((claim) => claim.did),
    ),
  ];
  if (!foreignPrimaryDids.length) return false;
  const rows = await db.read("accounts", {
    where: and(
      inArray(t.accounts.did, foreignPrimaryDids),
      eq(t.accounts.status, "departed"),
    ),
    limit: 1,
  });
  return rows.length > 0;
}

export function createAccountStorage(
  db: DatabaseExecutor,
  registryPds: (
    row: AccountRow,
    state?: "reserved" | "dispatched",
  ) => Promise<boolean>,
): AccountTransactor {
  const t = db.tables;
  const one = async <K extends keyof typeof t>(
    name: K,
    where: Parameters<DatabaseExecutor["update"]>[2],
  ) => (await db.read(name, { where, limit: 1 }))[0];
  const accountByDid = (did: string) =>
    one("accounts", eq(t.accounts.did, did));
  const assertNotDeparted = (status: string | undefined) => {
    if (status === "departed")
      throw new DomainError(
        "IdentityConflict",
        409,
        "Generic account writes cannot change departed authority",
      );
  };
  const getByDid = async (did: string) => parseAccount(await accountByDid(did));
  const listBoundAccounts = async (userId: string) =>
    db.transact(async () => {
      const bindings = await db.read("account_bindings", {
        where: eq(t.account_bindings.user_id, userId),
        orderBy: [asc(t.account_bindings.did)],
      });
      const rows = await Promise.all(bindings.map(({ did }) => getByDid(did)));
      return rows.filter((row): row is AccountRow => row !== null);
    });
  const listByEmail = async (email: string) =>
    (
      await db.read("accounts", {
        where: eq(sql`lower(${t.accounts.email})`, email.trim().toLowerCase()),
        orderBy: [asc(t.accounts.sequence)],
      })
    ).map((row) => parseAccount(row)!);
  const getByHandle = async (handle: string) =>
    parseAccount(
      await one(
        "accounts",
        eq(sql`lower(${t.accounts.handle})`, handle.trim().toLowerCase()),
      ),
    );
  const listExternalReservationsByEmail = async (email: string) =>
    (
      await db.read("migration_reservations", {
        where: eq(
          sql`lower(${t.migration_reservations.email})`,
          normalizeEmail(email),
        ),
        orderBy: [asc(t.migration_reservations.created_at)],
      })
    ).map((row) => ({
      workflowId: row.workflow_id,
      did: row.did,
      userId: row.user_id,
      state: row.state,
    }));
  const listEmailClaims = async (email: string): Promise<EmailClaim[]> => {
    const [claims, reservations] = await Promise.all([
      db.read("email_claims", {
        where: eq(sql`lower(${t.email_claims.email})`, normalizeEmail(email)),
        orderBy: [asc(t.email_claims.did)],
      }),
      listExternalReservationsByEmail(email),
    ]);
    const claimedDids = new Set(claims.map(({ did }) => did));
    return [
      ...claims.map(({ did, purpose }) => ({ did, purpose })),
      ...reservations
        .filter(
          ({ did, state }) => state !== "complete" && !claimedDids.has(did),
        )
        .map(({ did }): EmailClaim => ({ did, purpose: "external" })),
    ].sort(
      (a, b) =>
        a.did.localeCompare(b.did) || a.purpose.localeCompare(b.purpose),
    );
  };
  const getEmailClaim = async (email: string) => {
    const claims = await listEmailClaims(email);
    if (claims.length > 1)
      throw new DomainError(
        "AccountSelectionRequired",
        409,
        "This email has multiple claims; select an account explicitly",
      );
    return claims[0] ?? null;
  };
  const getHandleClaim = async (handle: string) =>
    (
      await one(
        "handle_claims",
        eq(sql`lower(${t.handle_claims.handle})`, handle.trim().toLowerCase()),
      )
    )?.did ?? null;
  const getVerifiedBinding = async (did: string) => {
    const binding = await one(
      "account_bindings",
      eq(t.account_bindings.did, did),
    );
    const account = await getByDid(did);
    return binding && account
      ? { did, userId: binding.user_id, email: account.email }
      : null;
  };
  const getVerifiedOwner = async ({ userId, sessionId }: OwnerSession) => {
    const user = await one(
      "user",
      and(eq(t.user.id, userId), eq(t.user.emailVerified, true))!,
    );
    const session = await one(
      "session",
      and(eq(t.session.id, sessionId), eq(t.session.userId, userId))!,
    );
    if (!user || !session) return null;
    const now = Date.now(),
      authenticatedAt = session.createdAt.getTime(),
      expiresAt = session.expiresAt.getTime();
    if (
      !Number.isFinite(authenticatedAt) ||
      !Number.isFinite(expiresAt) ||
      authenticatedAt > now ||
      authenticatedAt <= now - 600_000 ||
      expiresAt <= now
    )
      return null;
    return { userId: user.id, email: user.email, authenticatedAt };
  };
  const isForeignOwner = (ownerDid: string | undefined, expectedDid: string) =>
    Boolean(ownerDid && ownerDid !== expectedDid);
  const assertReturningEmailFree = async (did: string, email: string) => {
    const [emailRows, emailClaims, emailReservations] = await Promise.all([
      db.read("accounts", {
        where: eq(sql`lower(${t.accounts.email})`, email),
      }),
      db.read("email_claims", {
        where: eq(sql`lower(${t.email_claims.email})`, email),
      }),
      listExternalReservationsByEmail(email),
    ]);
    const foreignAccount = emailRows.some((item) =>
      isForeignOwner(item.did, did),
    );
    const foreignClaim = emailClaims.some((item) =>
      isForeignOwner(item.did, did),
    );
    const activeReservation = emailReservations.some(
      (item) => item.state !== "complete",
    );
    if (foreignAccount || foreignClaim || activeReservation)
      throw new DomainError(
        "EmailNotAvailable",
        409,
        "Destination email is reserved",
      );
  };
  const assertReturningHandleFree = async (did: string, handle: string) => {
    const [handleRow, handleClaim, migrationClaims] = await Promise.all([
      one("accounts", eq(sql`lower(${t.accounts.handle})`, handle)),
      one("handle_claims", eq(sql`lower(${t.handle_claims.handle})`, handle)),
      db.read("migration_reservations", {
        where: and(
          eq(sql`lower(${t.migration_reservations.handle})`, handle),
          ne(t.migration_reservations.state, "complete"),
        ),
        limit: 1,
      }),
    ]);
    const migrationClaim = migrationClaims[0];
    if (
      isForeignOwner(handleRow?.did, did) ||
      isForeignOwner(handleClaim?.did, did) ||
      isForeignOwner(migrationClaim?.did, did)
    )
      throw new DomainError("HandleNotAvailable", 409, "Handle is reserved");
  };
  const assertReturningEligibility = async (
    did: string,
    email: string,
    userId: string,
  ) => {
    const stored = await accountByDid(did);
    const previous = parseAccount(stored);
    if (
      !stored ||
      !previous ||
      stored.status !== "departed" ||
      previous.status !== "departed"
    )
      throw new DomainError(
        "IdentityConflict",
        409,
        "Only a departed account can return through incoming arrival",
      );
    const [binding, hold, user] = await Promise.all([
      one("account_bindings", eq(t.account_bindings.did, did)),
      one("account_departure_holds", eq(t.account_departure_holds.did, did)),
      one("user", eq(t.user.id, userId)),
    ]);
    if (binding)
      throw new DomainError(
        "IdentityConflict",
        409,
        "Account already has an owner",
      );
    if (hold)
      throw new DomainError(
        "IdentityConflict",
        409,
        "Departure hold must be resolved before return",
      );
    if (!user?.emailVerified || user.email !== email)
      throw new DomainError(
        "AccountMismatch",
        403,
        "Verified user does not own account",
      );
    return { stored, previous };
  };
  const reserveEmail = async (
    email: string,
    did: string,
    purpose: StoredEmailClaimPurpose,
    ownerUserId?: string,
  ) =>
    db.transact(async () => {
      email = normalizeEmail(email);
      await assertNoActiveArrival(db, email, did);
      assertNotDeparted((await accountByDid(did))?.status);
      const [claims, reservations] = await Promise.all([
        db.read("email_claims", {
          where: eq(sql`lower(${t.email_claims.email})`, email),
        }),
        listExternalReservationsByEmail(email),
      ]);
      const own = claims.find((claim) => claim.did === did);
      const conflictsWithOtherClaim = claims.some((claim) => {
        if (claim.did === did) return false;
        if (purpose === "primary") return claim.purpose !== "primary";
        if (purpose === "pending") return claim.purpose !== "primary";
        return true;
      });
      const conflictingReservation =
        !own &&
        reservations.some(
          (reservation) =>
            reservation.state !== "complete" &&
            (purpose === "pending"
              ? reservation.did === did ||
                !ownerUserId ||
                reservation.userId !== ownerUserId
              : purpose !== "primary" ||
                !ownerUserId ||
                reservation.userId !== ownerUserId),
        );
      if (
        conflictsWithOtherClaim ||
        conflictingReservation ||
        (own && own.purpose !== purpose) ||
        (!own && (await hasForeignDepartedPrimary(db, claims, did)))
      )
        throw new DomainError(
          "EmailNotAvailable",
          409,
          "Email address is reserved",
        );
      if (!own) {
        try {
          await db.insert("email_claims", { email, did, purpose });
        } catch (error) {
          translateConstraint(error, "EmailNotAvailable");
        }
      }
    });
  /** The claim `did` would end up holding, or null when it holds none yet.
   * Refuses a handle another DID holds, or an arrival or move has reserved. */
  const claimableHandle = async (handle: string, did: string) => {
    const arrival = await one(
      "arrivals",
      and(
        eq(t.arrivals.active, 1),
        isNotNull(t.arrivals.did_root),
        or(
          eq(sql`lower(${t.arrivals.handle})`, handle),
          eq(t.arrivals.did, did),
        ),
      )!,
    );
    if (arrival)
      throw new DomainError("HandleNotAvailable", 409, "Handle is reserved");
    const external = await one(
      "migration_reservations",
      and(
        eq(sql`lower(${t.migration_reservations.handle})`, handle),
        ne(t.migration_reservations.state, "complete"),
      )!,
    );
    const existing = await one(
      "handle_claims",
      eq(sql`lower(${t.handle_claims.handle})`, handle),
    );
    if (
      (external && external.did !== did) ||
      (existing && existing.did !== did)
    )
      throw new DomainError("HandleNotAvailable", 409, "Handle is reserved");
    return existing;
  };
  const assertHandleReservable = async (handle: string, did: string) =>
    db.transact(async () => {
      assertNotDeparted((await accountByDid(did))?.status);
      await claimableHandle(handle.trim().toLowerCase(), did);
    });
  const hasForeignHandleReservation = async (handle: string, did: string) => {
    const normalized = handle.trim().toLowerCase();
    const [arrival, external] = await Promise.all([
      one(
        "arrivals",
        and(
          eq(t.arrivals.active, 1),
          isNotNull(t.arrivals.did_root),
          eq(sql`lower(${t.arrivals.handle})`, normalized),
          ne(t.arrivals.did, did),
        )!,
      ),
      one(
        "migration_reservations",
        and(
          eq(sql`lower(${t.migration_reservations.handle})`, normalized),
          ne(t.migration_reservations.state, "complete"),
          ne(t.migration_reservations.did, did),
        )!,
      ),
    ]);
    return Boolean(arrival || external);
  };
  const reserveHandle = async (handle: string, did: string) =>
    db.transact(async () => {
      assertNotDeparted((await accountByDid(did))?.status);
      handle = handle.trim().toLowerCase();
      if (!(await claimableHandle(handle, did))) {
        try {
          await db.insert("handle_claims", { handle, did });
        } catch (error) {
          translateConstraint(error, "HandleNotAvailable");
        }
      }
    });
  const assertPds = async (row: AccountRow, previous?: AccountRow | null) => {
    if (!Number.isSafeInteger(row.pdsRevision) || Number(row.pdsRevision) < 1)
      throw new DomainError("InvalidAccount", 400, "Unknown account data host");
    if (
      previous?.pdsId === row.pdsId &&
      previous.pdsUrl === row.pdsUrl &&
      previous.pdsRevision === row.pdsRevision
    )
      return;
    if (await registryPds(row)) return;
    throw new DomainError("InvalidAccount", 400, "Unknown account data host");
  };
  const indexed = (row: AccountRow, data: string) => ({
    did: row.did,
    email: row.email,
    handle: row.handle,
    pds_id: row.pdsId,
    status: row.status,
    data,
  });
  const insertAccount = async (input: AccountRow, ownerUserId?: string) => {
    // Validate and commit the same authority payload, even while SQL waits.
    const row = withoutIndexedState(input) as AccountRow;
    assertAccountShape(row);
    assertNotDeparted(row.status);
    const serialized = JSON.stringify(row);
    try {
      await db.transact(async () => {
        await assertPds(row);
        await assertNoActiveArrival(db, row.email, row.did, row.handle);
        const previous = (
          await db.read("accounts", {
            orderBy: [desc(t.accounts.sequence)],
            limit: 1,
          })
        )[0];
        await db.insert("accounts", {
          ...indexed(row, serialized),
          sequence: (previous?.sequence ?? 0) + 1,
        });
        await reserveEmail(row.email, row.did, "primary", ownerUserId);
        await reserveHandle(row.handle, row.did);
      });
    } catch (error) {
      translateConstraint(error, "IdentityConflict");
    }
  };
  const saveAccount = async (
    input: AccountRow,
    ownerUserId?: string,
    {
      allowSameOwnerActiveMigrationReservation = false,
    }: { allowSameOwnerActiveMigrationReservation?: boolean } = {},
  ) => {
    const row = withoutIndexedState(input) as AccountRow;
    assertAccountShape(row);
    assertNotDeparted(row.status);
    const serialized = JSON.stringify(row);
    try {
      await db.transact(async () => {
        const stored = await accountByDid(row.did);
        const previous = parseAccount(stored);
        if (previous) assertNotDeparted(previous.status);
        await assertPds(row, previous);
        await assertNoActiveArrival(db, row.email, row.did, row.handle);
        if (!stored || !previous)
          throw new DomainError("AccountNotFound", 404, "Account not found");
        if (previous.email !== row.email) {
          const claims = await listEmailClaims(row.email);
          const activeReservations = (
            await listExternalReservationsByEmail(row.email)
          ).filter(
            (reservation) =>
              reservation.state !== "complete" && reservation.did !== row.did,
          );
          const allowedReservationDids =
            allowSameOwnerActiveMigrationReservation &&
            ownerUserId &&
            activeReservations.length > 0 &&
            activeReservations.every(
              (reservation) => reservation.userId === ownerUserId,
            )
              ? new Set(activeReservations.map(({ did }) => did))
              : new Set<string>();
          if (
            (!claims.some(
              ({ did, purpose }) => did === row.did && purpose === "primary",
            ) &&
              (await hasForeignDepartedPrimary(db, claims, row.did))) ||
            claims.some(
              (claim) =>
                claim.did !== row.did &&
                claim.purpose !== "primary" &&
                !(
                  claim.purpose === "external" &&
                  allowedReservationDids.has(claim.did)
                ),
            ) ||
            activeReservations.some(
              (reservation) => !allowedReservationDids.has(reservation.did),
            )
          )
            throw new DomainError(
              "EmailNotAvailable",
              409,
              "Email address is reserved",
            );
        }
        const handle = await getHandleClaim(row.handle);
        const external = await one(
          "migration_reservations",
          and(
            eq(
              sql`lower(${t.migration_reservations.handle})`,
              row.handle.toLowerCase(),
            ),
            ne(t.migration_reservations.state, "complete"),
          )!,
        );
        if (
          (handle && handle !== row.did) ||
          (external && external.did !== row.did)
        )
          throw new DomainError(
            "HandleNotAvailable",
            409,
            "Handle is reserved",
          );
        await db.update(
          "accounts",
          {
            ...indexed(row, serialized),
            ...(stored.pds_id !== row.pdsId
              ? { hosting_generation: stored.hosting_generation + 1 }
              : {}),
          },
          eq(t.accounts.did, row.did),
        );
      });
    } catch (error) {
      translateConstraint(error, "IdentityConflict");
    }
  };
  const bindVerifiedIdentity = async (
    input: BindVerifiedIdentity,
  ): Promise<string> =>
    db.transact(async () => {
      const row = assertBindingMatchesAccount(await getByDid(input.did), input);
      const user = await one("user", eq(t.user.id, input.userId));
      if (!user || user.email !== row.email || !user.emailVerified)
        throw new DomainError(
          "AccountMismatch",
          403,
          "Verified user does not own account",
        );
      const existing = await getVerifiedBinding(row.did);
      if (existing && existing.userId !== user.id)
        throw new DomainError(
          "IdentityConflict",
          409,
          "Account already has an owner",
        );
      await reserveEmail(row.email, row.did, "primary", user.id);
      try {
        await db.insert(
          "account_bindings",
          { did: row.did, user_id: user.id },
          { ignoreConflict: true },
        );
      } catch (error) {
        translateConstraint(error, "IdentityConflict");
      }
      return user.id;
    });
  const unbindAccount = async (did: string, expectedUserId?: string) =>
    db.transact(async () => {
      const binding = await one(
        "account_bindings",
        eq(t.account_bindings.did, did),
      );
      if (!binding) return;
      if (expectedUserId && binding.user_id !== expectedUserId)
        throw new DomainError(
          "IdentityConflict",
          409,
          "Account owner changed before unbinding",
        );
      await db.remove("account_bindings", eq(t.account_bindings.did, did));
    });
  const rebindVerifiedIdentity = async (input: BindVerifiedIdentity) =>
    db.transact(async () => {
      const row = assertBindingMatchesAccount(await getByDid(input.did), input);
      const user = await one("user", eq(t.user.id, input.userId));
      if (!user?.emailVerified || user.email !== row.email)
        throw new DomainError(
          "AccountMismatch",
          403,
          "Verified user does not own account",
        );
      await reserveEmail(row.email, row.did, "primary", user.id);
      const changed = await db.update(
        "account_bindings",
        { user_id: user.id },
        eq(t.account_bindings.did, row.did),
      );
      if (changed === 0) {
        try {
          await db.insert("account_bindings", {
            did: row.did,
            user_id: user.id,
          });
        } catch (error) {
          translateConstraint(error, "IdentityConflict");
        }
      }
    });
  const ensureVerifiedEmailUser = async (email: string): Promise<string> =>
    db.transact(async () => {
      email = normalizeEmail(email);
      let user = await one("user", eq(sql`lower(${t.user.email})`, email));
      if (!user) {
        user = {
          id: randomUUID(),
          name: email,
          email,
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        await db.insert("user", user);
      } else if (!user.emailVerified)
        await db.update(
          "user",
          { emailVerified: true, updatedAt: new Date() },
          eq(t.user.id, user.id),
        );
      return user.id;
    });
  // Active password/XRPC email challenges still establish verified local identity.
  const bindAccountToVerifiedEmailUser = async (
    input: LegacyVerifiedEmail,
  ): Promise<string> =>
    db.transact(async () => {
      const row = assertBindingMatchesAccount(await getByDid(input.did), input);
      const userId = await ensureVerifiedEmailUser(row.email);
      return bindVerifiedIdentity({
        did: row.did,
        email: row.email,
        userId,
      });
    });
  const reserveExternalMigration = async (
    input: ExternalMigrationReservation,
  ) =>
    db.transact(async () => {
      if (!input.handle || input.handle !== input.handle.trim().toLowerCase())
        throw new DomainError(
          "InvalidAccount",
          400,
          "Invalid destination handle",
        );
      const owner = await getVerifiedOwner({
        userId: input.userId,
        sessionId: input.sessionId,
      });
      if (!owner)
        throw new DomainError(
          "AccountMismatch",
          403,
          "Recent verified owner session required",
        );
      const email = normalizeEmail(owner.email);
      await assertNoActiveArrival(db, email, input.did, input.handle);
      const [emailClaims, emailReservations] = await Promise.all([
        db.read("email_claims", {
          where: eq(sql`lower(${t.email_claims.email})`, email),
        }),
        listExternalReservationsByEmail(email),
      ]);
      const sharedEmailConflict =
        emailClaims.some((claim) => claim.purpose !== "primary") ||
        (await hasForeignDepartedPrimary(db, emailClaims, input.did)) ||
        emailReservations.some(
          (reservation) =>
            reservation.state !== "complete" &&
            reservation.workflowId !== input.workflowId &&
            reservation.userId !== input.userId,
        );
      if (sharedEmailConflict)
        throw new DomainError(
          "EmailNotAvailable",
          409,
          "Destination email is reserved by another identity or account operation",
        );
      if ((await getByDid(input.did)) || (await getVerifiedBinding(input.did)))
        throw new DomainError(
          "IdentityConflict",
          409,
          "Identity already hosted",
        );
      if (
        (await getByHandle(input.handle)) ||
        (await getHandleClaim(input.handle))
      )
        throw new DomainError(
          "HandleNotAvailable",
          409,
          "Handle is already hosted",
        );
      if (
        !Number.isSafeInteger(input.targetPdsRevision) ||
        Number(input.targetPdsRevision) < 1 ||
        !(await registryPds(
          {
            did: input.did,
            email,
            handle: input.handle,
            status: "provisioning",
            pdsId: input.targetPdsId,
            pdsUrl: input.targetPdsUrl,
            pdsRevision: input.targetPdsRevision,
          },
          "reserved",
        ))
      )
        throw new DomainError(
          "InvalidAccount",
          400,
          "Unknown target data host",
        );
      const existing = await one(
        "migration_reservations",
        eq(t.migration_reservations.workflow_id, input.workflowId),
      );
      const reservation = {
        workflow_id: input.workflowId,
        did: input.did,
        handle: input.handle,
        email,
        user_id: input.userId,
        session_id: input.sessionId,
        target_pds_id: input.targetPdsId,
        target_pds_url: input.targetPdsUrl,
        target_pds_revision: input.targetPdsRevision ?? null,
      };
      if (existing) {
        if (
          Object.entries(reservation).some(
            ([key, value]) =>
              existing[key as keyof typeof reservation] !== value,
          )
        )
          throw new DomainError(
            "IdentityConflict",
            409,
            "Migration reservation changed",
          );
        return;
      }
      try {
        await db.insert("migration_reservations", {
          ...reservation,
          state: "reserved",
          created_at: new Date().toISOString(),
        });
      } catch (error) {
        translateConstraint(error, "IdentityConflict");
      }
    });
  return {
    getByDid,
    listBoundAccounts,
    listByEmail,
    getByHandle,
    listEmailClaims,
    getEmailClaim,
    getHandleClaim,
    hasForeignHandleReservation,
    getVerifiedBinding,
    getVerifiedOwner,
    listExternalReservationsByEmail,
    async getExternalReservationByEmail(email) {
      const rows = await listExternalReservationsByEmail(email);
      if (rows.length > 1)
        throw new DomainError(
          "AccountSelectionRequired",
          409,
          "Email has multiple migration reservations; use the plural lookup",
        );
      const row = rows[0];
      return row ? { did: row.did, userId: row.userId } : null;
    },
    async isVerifiedUserEmail({ userId, email }) {
      return Boolean(
        await one(
          "user",
          and(
            eq(t.user.id, userId),
            eq(sql`lower(${t.user.email})`, normalizeEmail(email)),
            eq(t.user.emailVerified, true),
          )!,
        ),
      );
    },
    async hasPendingExternalMigration(did) {
      const [adopting, arrival] = await Promise.all([
        one(
          "migration_reservations",
          and(
            eq(t.migration_reservations.did, did),
            ne(t.migration_reservations.state, "complete"),
          )!,
        ),
        one("arrivals", eq(t.arrivals.did_root, did)),
      ]);
      return Boolean(adopting || arrival);
    },
    async hasUnfinishedCreation(email, ownOperationId) {
      const address = normalizeEmail(email);
      const admission = await one(
        "operation_admissions",
        eq(t.operation_admissions.resource, `email:${address}`),
      );
      if (admission && admission.operation_id !== ownOperationId) {
        const operation = await one(
          "authority_operations",
          eq(t.authority_operations.id, admission.operation_id),
        );
        // The rule by which the next sign-up takes the address over: without a
        // pending obligation or a live lease, the operation has ended.
        if (
          !operation ||
          operation.pending ||
          (operation.worker_id &&
            (operation.lease_expires_at ?? 0) > (await db.databaseTime()))
        )
          return true;
      }
      const arrivals = await db.read("arrivals", {
        where: and(
          eq(sql`lower(${t.arrivals.email})`, address),
          eq(t.arrivals.active, 1),
        ),
      });
      for (const { operation_id } of arrivals)
        if (
          operation_id !== ownOperationId &&
          (await one(
            "arrival_replay",
            and(
              eq(t.arrival_replay.operation_id, operation_id),
              eq(t.arrival_replay.method, "com.atproto.server.createAccount"),
            )!,
          ))
        )
          return true;
      return false;
    },
    async hadPublishedPlcOperation(did) {
      return Boolean(
        await one("custody_operations", eq(t.custody_operations.did, did)),
      );
    },
    async listAccounts() {
      return (
        await db.read("accounts", { orderBy: [asc(t.accounts.sequence)] })
      ).map((row) => parseAccount(row)!);
    },
    async setTakedown(did, ref, syncPending) {
      const changed = await db.update(
        "accounts",
        { takedown_ref: ref, takedown_sync_pending: syncPending },
        eq(t.accounts.did, did),
      );
      if (changed === 0)
        throw new DomainError("AccountNotFound", 404, "Account not found");
    },
    async confirmTakedown(did, ref) {
      const changed = await db.update(
        "accounts",
        { takedown_sync_pending: false },
        and(
          eq(t.accounts.did, did),
          ref === null
            ? isNull(t.accounts.takedown_ref)
            : eq(t.accounts.takedown_ref, ref),
        )!,
      );
      return changed > 0;
    },
    async listPendingTakedowns() {
      return (
        await db.read("accounts", {
          where: eq(t.accounts.takedown_sync_pending, true),
          orderBy: [asc(t.accounts.did)],
        })
      ).map((row) => row.did);
    },
    insertAccount,
    saveAccount,
    bindVerifiedIdentity,
    unbindAccount,
    rebindVerifiedIdentity,
    ensureVerifiedEmailUser,
    bindAccountToVerifiedEmailUser,
    reserveExternalMigration,
    reserveEmail,
    reserveHandle,
    assertHandleReservable,
    async releaseEmail(email, did, purpose) {
      await db.transact(async () => {
        assertNotDeparted((await accountByDid(did))?.status);
        await db.remove(
          "email_claims",
          and(
            eq(sql`lower(${t.email_claims.email})`, normalizeEmail(email)),
            eq(t.email_claims.did, did),
            eq(t.email_claims.purpose, purpose),
          )!,
        );
      });
    },
    async releaseHandle(handle, did) {
      await db.transact(async () => {
        assertNotDeparted((await accountByDid(did))?.status);
        await db.remove(
          "handle_claims",
          and(
            eq(
              sql`lower(${t.handle_claims.handle})`,
              handle.trim().toLowerCase(),
            ),
            eq(t.handle_claims.did, did),
          )!,
        );
      });
    },
    async finalizeImportedAccount(input) {
      return db.transact(async () => {
        const reservation = await one(
          "migration_reservations",
          eq(t.migration_reservations.workflow_id, input.workflowId),
        );
        if (
          !reservation ||
          reservation.did !== input.did ||
          reservation.handle !== input.handle ||
          reservation.email !== normalizeEmail(input.email) ||
          reservation.user_id !== input.userId ||
          reservation.target_pds_id !== input.pdsId ||
          reservation.target_pds_url !== input.pdsUrl ||
          reservation.target_pds_revision !== input.pdsRevision
        )
          throw new DomainError(
            "IdentityConflict",
            409,
            "Imported identity does not match reservation",
          );
        const user = await one("user", eq(t.user.id, input.userId));
        if (!user?.emailVerified || user.email !== normalizeEmail(input.email))
          throw new DomainError(
            "AccountMismatch",
            403,
            "Verified destination owner changed",
          );
        if (reservation.state !== "reserved") {
          const existing = await getByDid(input.did),
            binding = await getVerifiedBinding(input.did);
          if (
            existing?.email === input.email &&
            existing.handle === input.handle &&
            existing.pdsId === input.pdsId &&
            existing.pdsUrl === input.pdsUrl &&
            existing.pdsRevision === input.pdsRevision &&
            binding?.userId === input.userId
          )
            return existing;
          throw new DomainError(
            "IdentityConflict",
            409,
            "Completed import differs from reservation",
          );
        }
        if (
          (await getByDid(input.did)) ||
          (await getByHandle(input.handle)) ||
          (await getVerifiedBinding(input.did))
        )
          throw new DomainError(
            "IdentityConflict",
            409,
            "Imported account authority is reserved",
          );
        const row: AccountRow = {
          did: input.did,
          email: input.email,
          emailVerified: true,
          handle: input.handle,
          pdsId: input.pdsId,
          pdsUrl: input.pdsUrl,
          pdsRevision: input.pdsRevision,
          status: "provisioning",
          createdAt: new Date().toISOString(),
        };
        await insertAccount(row, input.userId);
        await db.insert("account_bindings", {
          did: input.did,
          user_id: input.userId,
        });
        await db.update(
          "migration_reservations",
          { state: "placed" },
          eq(t.migration_reservations.workflow_id, input.workflowId),
        );
        return row;
      });
    },
    /** Saved-user binding for a placed incoming arrival account. Fails closed:
     * an existing binding must already be this user's (an exact repeat changes
     * nothing); a binding to a different user is a conflict and changes nothing. */
    async bindPlacedAccount(did, userId) {
      await db.transact(async () => {
        assertNotDeparted((await accountByDid(did))?.status);
        const existing = await one(
          "account_bindings",
          eq(t.account_bindings.did, did),
        );
        if (existing) {
          if (existing.user_id !== userId)
            throw new DomainError(
              "IdentityConflict",
              409,
              "This account is already bound to a different verified user",
            );
          return;
        }
        await db.insert("account_bindings", { did, user_id: userId });
      });
    },
    async placeReturningAccount(input) {
      const email = normalizeEmail(input.email);
      const handle = input.handle.trim().toLowerCase();
      try {
        await db.transact(async () => {
          const { stored, previous } = await assertReturningEligibility(
            input.did,
            email,
            input.userId,
          );
          const row = withoutIndexedState({
            did: input.did,
            email,
            emailVerified: true,
            handle,
            pdsId: input.pdsId,
            pdsUrl: input.pdsUrl,
            pdsRevision: input.pdsRevision,
            status: "provisioning" as const,
            createdAt: previous.createdAt ?? new Date().toISOString(),
          }) as AccountRow;
          assertAccountShape(row);
          await assertPds(row);
          await assertNoActiveArrival(db, email, input.did, handle);
          await assertReturningEmailFree(input.did, email);
          await assertReturningHandleFree(input.did, handle);
          const changed = await db.update(
            "accounts",
            {
              ...indexed(row, JSON.stringify(row)),
              hosting_generation: stored.hosting_generation + 1,
            },
            and(
              eq(t.accounts.did, input.did),
              eq(t.accounts.status, "departed"),
            )!,
          );
          if (changed !== 1)
            throw new DomainError(
              "IdentityConflict",
              409,
              "Departed account changed before return placement",
            );
          await db.remove("email_claims", eq(t.email_claims.did, input.did));
          await db.insert("email_claims", {
            email,
            did: input.did,
            purpose: "primary",
          });
          await db.remove("handle_claims", eq(t.handle_claims.did, input.did));
          await db.insert("handle_claims", { handle, did: input.did });
          await db.insert("account_bindings", {
            did: input.did,
            user_id: input.userId,
          });
        });
      } catch (error) {
        translateConstraint(error, "IdentityConflict");
      }
    },
    async activatePlacedAccount(did) {
      await db.transact(async () => {
        const row = await getByDid(did);
        if (!row || row.status !== "provisioning")
          throw new DomainError(
            "IdentityConflict",
            409,
            "Placed account is not pending activation",
          );
        await saveAccount({ ...row, status: "active" });
      });
    },
    async activateImportedAccount(input) {
      return db.transact(async () => {
        const reservation = await one(
          "migration_reservations",
          eq(t.migration_reservations.workflow_id, input.workflowId),
        );
        if (
          !reservation ||
          reservation.did !== input.did ||
          reservation.user_id !== input.userId ||
          !["placed", "complete"].includes(reservation.state)
        )
          throw new DomainError(
            "IdentityConflict",
            409,
            "Imported account is not placed for activation",
          );
        const row = await getByDid(input.did),
          binding = await getVerifiedBinding(input.did);
        if (
          !row ||
          row.pdsId !== reservation.target_pds_id ||
          row.pdsUrl !== reservation.target_pds_url ||
          (row.pdsRevision ?? null) !== reservation.target_pds_revision ||
          binding?.userId !== input.userId ||
          (reservation.state === "complete" && row.status !== "active") ||
          (reservation.state === "placed" && row.status !== "provisioning")
        )
          throw new DomainError(
            "IdentityConflict",
            409,
            "Imported account state changed",
          );
        if (reservation.state === "complete") return row;
        const activated = { ...row, status: "active" as const };
        await saveAccount(activated);
        await db.update(
          "migration_reservations",
          { state: "complete" },
          eq(t.migration_reservations.workflow_id, input.workflowId),
        );
        return activated;
      });
    },
  };
}

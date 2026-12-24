import { invalidateAccountApprovals } from "../oauth-approval.mjs";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gt, isNotNull, ne, sql } from "drizzle-orm";
import { HttpError } from "../../http/http-error.mjs";
import { adminAuditEvent } from "../../accounts/admin-audit.js";
import { normalizeEmail } from "../../accounts/rules.js";
const fail = (status, error, message, options) =>
  new HttpError(status, error, message, options);

const constantTimeEqualHex = (left, right) => {
  const a = Buffer.from(String(left ?? ""), "hex");
  const b = Buffer.from(String(right ?? ""), "hex");
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
};

function requireRevocationDid(did) {
  if (typeof did !== "string" || !did.startsWith("did:"))
    throw fail(404, "AccountNotFound", "Account not found");
}

const readProofVersion = async (db, did) =>
  (await db.get("security:versions", did)) ?? 0;

async function releasePending(db, did) {
  const claims = db.tables.email_claims;
  await db.remove(
    "email_claims",
    and(eq(claims.did, did), eq(claims.purpose, "pending")),
  );
  await db.delete("security:pending-email", did);
}

/** Retire selected-DID authority on the caller's transaction. Ordinary local
 * revocation limits flow cleanup to authenticated selections. `verifiedEmail`
 * adds the flows that proved that mailbox. Mailboxes, shared sessions and
 * legacy credential policy are owned by the caller. */
export async function revokeDidAuthority(
  db,
  did,
  { authenticatedFlowsOnly = false, verifiedEmail } = {},
) {
  requireRevocationDid(did);
  const tokenKeys = [];
  const successorKeys = [];
  for (const { key, value } of await db.list("oauth:tokens")) {
    if (value.data.did !== did) continue;
    tokenKeys.push(key);
    for (const previous of value.previousIds ?? [])
      successorKeys.push(previous);
  }
  await db.deleteMany("oauth:tokens", tokenKeys);
  await db.deleteMany("oauth:token-successors", successorKeys);
  await invalidateAccountApprovals(db, did);
  await db.deleteMany(
    "oauth:device-accounts",
    await db.deviceAccountMemberships.findKeys({ did }),
  );
  const requestKeys = (await db.list("oauth:requests"))
    .filter(({ value }) => value.did === did)
    .map(({ key }) => key);
  await db.deleteMany("oauth:requests", requestKeys);
  const flowKeys = (await db.list("auth-flows"))
    .filter(
      ({ value }) =>
        value.authDid === did ||
        (verifiedEmail !== undefined && value.authEmail === verifiedEmail) ||
        (!authenticatedFlowsOnly && value.consentDid === did),
    )
    .map(({ key }) => key);
  await db.deleteMany("auth-flows", flowKeys);
  await db.delete("oauth:grants", did);
  const proofVersion = (await readProofVersion(db, did)) + 1;
  await db.set("security:versions", did, proofVersion);
  await releasePending(db, did);
  return proofVersion;
}

/** Pinned Better Auth schema and account authority share one physical executor.
 * @returns {import('../authentication-state.port.js').AuthenticationState} */
export function createAccountAuthority({ db, accounts }) {
  const t = db.tables;
  const tx = (operation) => db.transact(operation);
  const account = async (did) => {
    const row = await accounts.get(did);
    if (
      !row ||
      row.did !== did ||
      ["deleted", "provisioning", "departed"].includes(row.status)
    )
      throw fail(404, "AccountNotFound", "Account not found");
    return row;
  };
  const assertNotDeparted = (row) => {
    if (row?.status === "departed")
      throw fail(404, "AccountNotFound", "Account not found");
  };
  const identity = async (did) =>
    (await accounts.storage.getVerifiedBinding(did))?.userId;
  const version = (did) => readProofVersion(db, did);
  const claims = (email) => accounts.storage.listEmailClaims(email);
  const claim = (email) => accounts.storage.getEmailClaim(email);
  const reserve = async (email, did, purpose, userId) => {
    const existing = await claims(email);
    const conflict = existing.some((claim) => {
      if (claim.purpose === "external") return false;
      if (claim.did === did && claim.purpose === purpose) return false;
      const canSharePrimaryClaim =
        claim.purpose === "primary" &&
        (purpose === "primary" || purpose === "pending");
      return !canSharePrimaryClaim;
    });
    if (conflict)
      throw fail(409, "EmailNotAvailable", "This email address cannot be used");
    await accounts.storage.reserveEmail(email, did, purpose, userId);
  };
  const pendingEmail = async (did) => {
    if ((await accounts.get(did))?.status === "departed") return null;
    const value = await db.get("security:pending-email", did);
    if (
      value &&
      value.expiresAt > Date.now() &&
      value.version === (await version(did))
    )
      return value;
    if (value) await releasePending(db, did);
    return null;
  };
  const sameOwnerActiveReservations = async (
    email,
    did,
    reservations,
    allowSameOwnerActiveMigrationReservation,
  ) => {
    if (!allowSameOwnerActiveMigrationReservation)
      return { userId: undefined, dids: new Set() };
    const active = reservations.filter(
      (reservation) =>
        reservation.did !== did && reservation.state !== "complete",
    );
    if (!active.length) return { userId: undefined, dids: new Set() };
    const userId = active[0].userId;
    if (
      active.some((reservation) => reservation.userId !== userId) ||
      !(await accounts.storage.isVerifiedUserEmail({ userId, email }))
    )
      return { userId: undefined, dids: new Set() };
    return {
      userId,
      dids: new Set(active.map(({ did: reservationDid }) => reservationDid)),
    };
  };
  const exclusiveEmailClaims = (existing, allowedReservationDids) =>
    existing.filter(
      ({ did: claimDid, purpose }) =>
        purpose !== "primary" &&
        !(purpose === "external" && allowedReservationDids.has(claimDid)),
    );
  const emailAvailability = async (
    email,
    did,
    {
      allowOwnBackup = false,
      purpose = "primary",
      allowSameOwnerActiveMigrationReservation = false,
    } = {},
  ) => {
    email = normalizeEmail(email);
    const arrival = await db.read("arrivals", {
      where: and(
        eq(t.arrivals.active, 1),
        isNotNull(t.arrivals.did_root),
        eq(sql`lower(${t.arrivals.email})`, email),
      ),
      limit: 1,
    });
    if (arrival.length > 0)
      throw fail(409, "EmailNotAvailable", "This email address cannot be used");
    const isCurrentEmail = normalizeEmail((await account(did)).email) === email;
    let existing = await claims(email);
    for (const pending of existing.filter(
      ({ purpose }) => purpose === "pending",
    ))
      await pendingEmail(pending.did);
    existing = await claims(email);
    const primaryClaimByAnotherDid =
      !isCurrentEmail &&
      existing.some(
        ({ did: ownerDid, purpose: claimPurpose }) =>
          ownerDid !== did && claimPurpose === "primary",
      );
    const reservations =
      await accounts.storage.listExternalReservationsByEmail(email);
    const { userId: reservationOwnerUserId, dids: allowedReservationDids } =
      await sameOwnerActiveReservations(
        email,
        did,
        reservations,
        allowSameOwnerActiveMigrationReservation && purpose === "pending",
      );
    const exclusive = exclusiveEmailClaims(existing, allowedReservationDids);
    const ownBackup =
      allowOwnBackup &&
      exclusive.length === 1 &&
      exclusive[0].did === did &&
      exclusive[0].purpose === "backup";
    const ownPending =
      purpose === "pending" &&
      exclusive.length === 1 &&
      exclusive[0].did === did &&
      exclusive[0].purpose === "pending";
    const backupOverlapsPrimary =
      purpose === "backup" &&
      existing.some(({ purpose: current }) => current === "primary");
    if (
      primaryClaimByAnotherDid ||
      (exclusive.length > 0 && !ownBackup && !ownPending) ||
      backupOverlapsPrimary ||
      reservations.some(
        (reservation) =>
          reservation.did !== did &&
          reservation.state !== "complete" &&
          !allowedReservationDids.has(reservation.did),
      )
    )
      throw fail(409, "EmailNotAvailable", "This email address cannot be used");
    return { exclusive, allowedReservationDids, reservationOwnerUserId };
  };
  const assertEmailAvailable = async (email, did, options) => {
    await emailAvailability(email, did, options);
    return email;
  };
  const bindVerifiedIdentity = ({ did, email, userId }) =>
    tx(async () => {
      const row = await account(did);
      if (row.email !== email)
        throw fail(
          403,
          "AccountMismatch",
          "Verified email does not match account",
        );
      const linked = userId
        ? await accounts.storage.bindVerifiedIdentity({ did, email, userId })
        : await accounts.storage.bindAccountToVerifiedEmailUser({ did, email });
      if (userId && row.emailVerified === false)
        await accounts.save({ ...row, emailVerified: true });
      return linked;
    });
  const syncBoundAccountEmailVerification = ({ did, email, userId }) =>
    tx(async () => {
      const row = await account(did);
      const normalizedEmail = normalizeEmail(email);
      if (
        typeof userId !== "string" ||
        !userId ||
        row.email !== normalizedEmail ||
        (await identity(did)) !== userId ||
        !(await accounts.storage.isVerifiedUserEmail({
          userId,
          email: normalizedEmail,
        }))
      )
        throw fail(
          403,
          "AccountMismatch",
          "Verified identity does not own account",
        );
      if (row.emailVerified !== true)
        await accounts.save({ ...row, emailVerified: true });
    });
  const clearEmailProofs = async (email) => {
    for (const type of ["sign-in", "email-verification", "forget-password"])
      await db.remove(
        "verification",
        eq(t.verification.identifier, `${type}-otp-${email}`),
      );
  };
  const revokeLocal = async (
    did,
    { preserveBrowserSessions = false, endUnfinishedSignIns = false } = {},
  ) => {
    requireRevocationDid(did);
    const row = await accounts.get(did);
    assertNotDeparted(row);
    const userId = await identity(did);
    if (userId && !preserveBrowserSessions)
      await db.remove("session", eq(t.session.userId, userId));
    if (row) await clearEmailProofs(row.email);
    await revokeDidAuthority(db, did, {
      authenticatedFlowsOnly: true,
      verifiedEmail: endUnfinishedSignIns ? row?.email : undefined,
    });
    await db.set("security:revoked-at", did, Date.now());
  };
  const backupCount = async (did) =>
    (await db.read("backup_emails", { where: eq(t.backup_emails.did, did) }))
      .length;
  const backupOwner = async (email) => {
    const row = (
      await db.read("backup_emails", {
        // Matches the case-insensitive backup_emails_ci uniqueness index.
        where: eq(sql`lower(${t.backup_emails.email})`, normalizeEmail(email)),
        limit: 1,
      })
    )[0];
    return row ? { did: row.did } : undefined;
  };
  return {
    account,
    identity,
    version,
    claims,
    claim,
    pendingEmail,
    assertEmailAvailable,
    bindVerifiedIdentity,
    syncBoundAccountEmailVerification,
    async initializeClaims() {
      await tx(async () => {
        for (const row of await accounts.list()) {
          if (
            (await claims(row.email)).some(
              (existing) =>
                existing.did === row.did && existing.purpose === "primary",
            )
          )
            continue;
          await reserve(row.email, row.did, "primary");
        }
      });
    },
    async hasLiveSession(sessionId, userId) {
      return Boolean(
        (
          await db.read("session", {
            where: and(
              eq(t.session.id, sessionId),
              eq(t.session.userId, userId),
              gt(t.session.expiresAt, new Date()),
            ),
            limit: 1,
          })
        )[0],
      );
    },
    async revokeLocal(did, options) {
      await tx(() => revokeLocal(did, options));
    },
    async commitEmailChange({
      did,
      email,
      recovery,
      verified,
      previousEmail,
      actor,
      hostScoped = false,
    }) {
      email = normalizeEmail(email);
      await tx(async () => {
        const row = await account(did);
        await assertEmailAvailable(email, did, {
          allowOwnBackup: recovery,
          purpose: verified ? "pending" : "primary",
          allowSameOwnerActiveMigrationReservation: verified && !recovery,
        });
        const previousUserId = await identity(did);
        const destinationUserId = verified
          ? await accounts.storage.ensureVerifiedEmailUser(email)
          : undefined;
        await revokeLocal(did, {
          preserveBrowserSessions: (verified && !recovery) || hostScoped,
          endUnfinishedSignIns: hostScoped,
        });
        for (const address of [row.email, email])
          await clearEmailProofs(address);
        if (!verified)
          await accounts.storage.unbindAccount(did, previousUserId);
        await db.remove(
          "backup_emails",
          and(
            eq(sql`lower(${t.backup_emails.email})`, email),
            eq(t.backup_emails.did, did),
          ),
        );
        await db.remove(
          "email_claims",
          and(
            eq(sql`lower(${t.email_claims.email})`, email),
            eq(t.email_claims.did, did),
          ),
        );
        await db.remove(
          "email_claims",
          and(
            eq(t.email_claims.did, did),
            eq(t.email_claims.purpose, "primary"),
          ),
        );
        await accounts.storage.saveAccount(
          { ...row, email, emailVerified: verified },
          destinationUserId,
          {
            allowSameOwnerActiveMigrationReservation: verified && !recovery,
          },
        );
        await reserve(email, did, "primary", destinationUserId);
        if (verified)
          await accounts.storage.rebindVerifiedIdentity({
            did,
            email,
            userId: destinationUserId,
          });
        const addresses = { previousEmail, email };
        await db.set(
          "security:events",
          randomUUID(),
          actor
            ? adminAuditEvent("admin-email-change", did, actor, addresses)
            : {
                type: recovery ? "recovery" : "email-change",
                did,
                ...addresses,
                at: new Date(),
              },
        );
      });
    },
    async confirmEmail({ did, email }) {
      await tx(async () => {
        const userId =
          (await identity(did)) ?? (await bindVerifiedIdentity({ did, email }));
        await db.update(
          "user",
          { emailVerified: true, updatedAt: new Date() },
          eq(t.user.id, userId),
        );
        await accounts.save({ ...(await account(did)), emailVerified: true });
      });
    },
    async reservePendingEmail({
      did,
      email,
      recovery,
      backupEmail,
      expiresAt,
    }) {
      email = normalizeEmail(email);
      return tx(async () => {
        const row = await account(did);
        const { allowedReservationDids, reservationOwnerUserId } =
          await emailAvailability(email, did, {
            allowOwnBackup: recovery,
            purpose: "pending",
            allowSameOwnerActiveMigrationReservation: !recovery,
          });
        if (email === row.email)
          throw fail(400, "InvalidEmail", "Choose a different primary email");
        await releasePending(db, did);
        const existingClaims = await claims(email);
        const exclusiveClaims = exclusiveEmailClaims(
          existingClaims,
          allowedReservationDids,
        );
        const ownBackup =
          recovery &&
          exclusiveClaims.length === 1 &&
          exclusiveClaims[0].did === did &&
          exclusiveClaims[0].purpose === "backup";
        if (exclusiveClaims.length === 0)
          await reserve(email, did, "pending", reservationOwnerUserId);
        else if (!ownBackup)
          throw fail(
            409,
            "EmailNotAvailable",
            "This email address cannot be used",
          );
        await db.set("security:pending-email", did, {
          email,
          recovery,
          backupEmail,
          expiresAt,
          version: await version(did),
        });
        return {
          row,
          email,
          purpose: recovery ? "recovery-new-email" : "email-new",
        };
      });
    },
    async consumeChallenge({
      id,
      purpose,
      hash,
      expected,
      malformed,
      consume = true,
    }) {
      const result = await tx(async () => {
        const row = await db.get("security:challenges", id);
        const bad = () => ({
          error: fail(400, "InvalidToken", "Invalid or already used token"),
        });
        if (!row || malformed || row.consumedAt || row.purpose !== purpose)
          return bad();
        if (row.expiresAt <= Date.now())
          return { error: fail(400, "ExpiredToken", "This token has expired") };
        if (row.attempts >= 5 || row.version !== (await version(row.did)))
          return bad();
        const current = await accounts.get(row.did);
        if (current?.status === "departed") return bad();
        const now = Date.now();
        const limitKey = `failed/${row.email}/${Math.floor(now / 3_600_000)}`;
        const count = (await db.get("security:limits", limitKey)) ?? 0;
        if (count >= 15) {
          const until = (Math.floor(now / 3_600_000) + 1) * 3_600_000;
          return {
            error: fail(
              429,
              "RateLimitExceeded",
              "Too many attempts; try again later",
              {
                retryAfterSeconds: Math.max(1, Math.ceil((until - now) / 1000)),
              },
            ),
          };
        }
        if (
          !constantTimeEqualHex(hash, row.hash) ||
          (expected.did && row.did !== expected.did) ||
          (expected.email && row.email !== expected.email)
        ) {
          await db.set("security:limits", limitKey, count + 1);
          row.attempts++;
          await db.set("security:challenges", id, row);
          return bad();
        }
        if (
          !current ||
          current.did !== row.did ||
          ["deleted", "provisioning", "departed"].includes(current.status)
        )
          return bad();
        if (consume) {
          row.consumedAt = now;
          await db.set("security:challenges", id, row);
        }
        return { row };
      });
      if (result.error) throw result.error;
      return result.row;
    },
    async listBackupEmails(did) {
      return (
        await db.read("backup_emails", {
          where: eq(t.backup_emails.did, did),
          orderBy: [asc(t.backup_emails.created_at)],
        })
      ).map((item) => ({
        email: item.email,
        createdAt: item.created_at,
        verified: true,
      }));
    },
    backupCount,
    backupOwner,
    async addBackupEmail(did, email) {
      email = normalizeEmail(email);
      return tx(async () => {
        assertNotDeparted(await accounts.get(did));
        if ((await backupCount(did)) >= 3)
          throw fail(
            400,
            "BackupLimitExceeded",
            "At most three verified backup emails are supported",
          );
        await reserve(email, did, "backup");
        await db.insert("backup_emails", {
          email,
          did,
          created_at: new Date().toISOString(),
        });
        return {};
      });
    },
    async removeBackupEmail(did, email) {
      email = normalizeEmail(email);
      await tx(async () => {
        assertNotDeparted(await accounts.get(did));
        await db.remove(
          "backup_emails",
          and(
            eq(t.backup_emails.did, did),
            eq(sql`lower(${t.backup_emails.email})`, email),
          ),
        );
        await db.remove(
          "email_claims",
          and(
            eq(t.email_claims.did, did),
            eq(sql`lower(${t.email_claims.email})`, email),
            eq(t.email_claims.purpose, "backup"),
          ),
        );
        for (const { key, value } of await db.list("security:challenges"))
          if (value.did === did && value.email?.trim().toLowerCase() === email)
            await db.delete("security:challenges", key);
        if (
          (await pendingEmail(did))?.backupEmail?.trim().toLowerCase() === email
        )
          await releasePending(db, did);
      });
    },
    async clearDeletedAccountRecovery(did) {
      await tx(async () => {
        assertNotDeparted(await accounts.get(did));
        await db.remove("backup_emails", eq(t.backup_emails.did, did));
        await db.remove(
          "email_claims",
          and(
            eq(t.email_claims.did, did),
            ne(t.email_claims.purpose, "primary"),
          ),
        );
      });
    },
  };
}

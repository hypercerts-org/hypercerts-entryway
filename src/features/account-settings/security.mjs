import { randomUUID } from "node:crypto";
import { adminAuditEvent } from "../../accounts/admin-audit.js";
import { fail, normalizeEmail } from "../../accounts/security-primitives.mjs";
import { isTakenDown } from "../../accounts/takedown.js";

const assertLegacyMainScope = (actor) => {
  if (
    actor.kind === "legacy" &&
    actor.scope !== undefined &&
    actor.scope !== "com.atproto.access"
  )
    throw fail(403, "InsufficientScope", "A main-password session is required");
};

export function createAccountSettingsSecurity({
  db,
  config,
  proofs,
  authority,
  accounts,
  accountAccess,
  legacy,
  changeEmailAuthority,
}) {
  const {
    account,
    principal,
    pendingEmail,
    activeChallengeId,
    assertEmailAvailable,
    requireAdmin,
    authorizeAccount,
    issue,
    commitProof,
    revokeAccount,
    serialized,
    ownership,
  } = proofs;
  // An unconfirmed address may be wrong, so a code sent to it proves nothing, and
  // apps give their tokens to the PDS. Only the console, which signs in by a code
  // sent to that address, changes it here. Everyone else enters the main password
  // on the account-recovery page.
  const setEmailUrl = new URL("/recover/email", config.issuer).href;
  const assertMayChangeEmail = (row, actor) => {
    if (row.emailVerified === false && actor.kind !== "better-auth")
      throw fail(
        400,
        "InvalidRequest",
        `This account's email was never confirmed, so an app cannot change it. Set it with your main password at ${setEmailUrl}`,
      );
  };
  const readLoginEmailUsage = async (email) => ({
    claims: await accounts.storage.listEmailClaims(email),
    reservations: await accounts.storage.listExternalReservationsByEmail(email),
  });
  const requestEmailUpdate = async (
    actor,
    { exposeChallengeId = false } = {},
  ) => {
    const row = await principal(actor);
    assertLegacyMainScope(actor);
    assertMayChangeEmail(row, actor);
    const issued = await issue(
      "email-old",
      row,
      row.email,
      {},
      {
        exposeChallengeId,
      },
    );
    return {
      tokenRequired: true,
      ...(issued.challengeId ? { challengeId: issued.challengeId } : {}),
    };
  };
  const performEmailUpdate = async (
    actor,
    { email, token, emailAuthFactor },
    { exposeChallengeId = false } = {},
  ) => {
    if (emailAuthFactor !== undefined)
      throw fail(400, "InvalidRequest", "Email second factor is not supported");
    const row = await principal(actor);
    assertLegacyMainScope(actor);
    assertMayChangeEmail(row, actor);
    if (!token)
      throw fail(400, "TokenRequired", "Verify the current email first");
    email = await assertEmailAvailable(email, row.did, {
      purpose: "pending",
      allowSameOwnerActiveMigrationReservation: true,
    });
    const proof = await commitProof(
      token,
      "email-old",
      { did: row.did, email: row.email },
      () =>
        authority.reservePendingEmail({
          did: row.did,
          email,
          recovery: false,
          expiresAt: Date.now() + 600_000,
        }),
    );
    const issued = await issue(
      "email-new",
      proof.row,
      proof.email,
      {},
      {
        exposeChallengeId,
      },
    );
    return {
      pending: true,
      ...(issued.challengeId ? { challengeId: issued.challengeId } : {}),
    };
  };
  const requestBackupEmail = async (
    actor,
    { email },
    { exposeChallengeId = false } = {},
  ) => {
    const row = await principal(actor, true);
    email = await assertEmailAvailable(email, row.did, {
      purpose: "backup",
    });
    if (row.email === email)
      throw fail(400, "InvalidEmail", "Backup email must differ from primary");
    if ((await authority.backupCount(row.did)) >= 3)
      throw fail(
        400,
        "BackupLimitExceeded",
        "At most three verified backup emails are supported",
      );
    return await issue("backup-add", row, email, {}, { exposeChallengeId });
  };
  const assertLoginEmailUsage = async (identity, email, usage) => {
    if (identity?.emailVerified !== true)
      throw fail(403, "AccountMismatch", "Verify your email before signing in");
    const hasPrimaryClaim = usage.claims.some(
      ({ purpose }) => purpose === "primary",
    );
    const activeReservations = usage.reservations.filter(
      ({ state }) => state !== "complete",
    );
    const ownsActiveReservation =
      activeReservations.some(({ userId }) => userId === identity.userId) &&
      (await accounts.storage.isVerifiedUserEmail({
        userId: identity.userId,
        email,
      }));
    const hasBlockingClaim = usage.claims.some(
      ({ purpose }) =>
        purpose === "backup" ||
        (purpose === "pending" && !hasPrimaryClaim && !ownsActiveReservation),
    );
    const ownsUnhostedReservation =
      activeReservations.length === 0 || ownsActiveReservation;
    if (hasBlockingClaim || (!hasPrimaryClaim && !ownsUnhostedReservation))
      throw fail(
        409,
        "EmailReserved",
        "This address is reserved for account security. Use the recovery page if needed.",
      );
  };
  /** Throws when an administrator may not reactivate this account. The PDS
   * refuses it too, but only after the operation is recorded, and an operation
   * that the PDS never accepts keeps the account locked. */
  const assertMayReactivate = async (row) => {
    if (isTakenDown(row))
      throw fail(
        409,
        "AccountUnavailable",
        "Reverse the takedown before reactivating this account",
      );
    if (await accounts.readCurrentDepartureHold(row.did))
      throw fail(
        409,
        "DepartureHeld",
        "Resolve this account's departure hold first",
      );
  };
  const operations = {
    async assertLoginEmail(identity) {
      const email = normalizeEmail(identity?.email);
      const usage = await readLoginEmailUsage(email);
      await assertLoginEmailUsage(identity, email, usage);
      const resolution = await accountAccess.resolveBoundAccounts(identity);
      if (resolution.kind === "unbound") {
        // Shared emails can match several DIDs; any established account with
        // this primary email and no binding to the identity needs repair. A
        // departed account is history, not authority: its owner signs in
        // unbound to return it through incoming migration.
        for (const { did, purpose } of usage.claims) {
          if (purpose !== "primary") continue;
          const account = await accounts.get(did);
          if (account && !["provisioning", "departed"].includes(account.status))
            return { kind: "account-requires-repair" };
        }
      }
      // A bound `provisioning` account is an unfinished incoming move: its email
      // was verified at binding and the row stays frozen until activation.
      if (
        resolution.kind === "single" &&
        resolution.account.status !== "provisioning"
      )
        await authority.syncBoundAccountEmailVerification({
          did: resolution.account.did,
          email,
          userId: identity.userId,
        });
      return resolution;
    },
    async summary(actor) {
      const row = await principal(actor);
      return {
        email: row.email,
        emailVerified: row.emailVerified !== false,
        pendingEmail: (await pendingEmail(row.did))?.email ?? null,
        passwordEnabled: await legacy.hasPassword(row.did),
        backupEmails: await authority.listBackupEmails(row.did),
      };
    },
    async pendingEmailChallengeId(actor) {
      const row = await principal(actor);
      const pending = await pendingEmail(row.did);
      return pending && !pending.recovery
        ? await activeChallengeId("email-new", {
            did: row.did,
            email: pending.email,
          })
        : null;
    },
    async requestEmailConfirmation(actor) {
      const row = await principal(actor);
      // No token can complete a pending email change while the current address
      // is unconfirmed, so confirm the address on file instead.
      const pending =
        row.emailVerified === false && actor.kind !== "better-auth"
          ? null
          : await pendingEmail(row.did);
      return await issue(
        pending ? "email-new" : "email-confirm",
        row,
        pending?.email ?? row.email,
      );
    },
    async confirmEmail(actor, { email, token }) {
      const row = await principal(actor);
      email = normalizeEmail(email);
      const pending = await pendingEmail(row.did);
      if (pending?.email === email && !pending.recovery) {
        assertMayChangeEmail(row, actor);
        return commitProof(token, "email-new", { did: row.did, email }, () =>
          changeEmailAuthority(row.did, email),
        );
      }
      if (row.email !== email)
        throw fail(400, "InvalidEmail", "Email does not match account");
      return commitProof(
        token,
        "email-confirm",
        { did: row.did, email },
        async () => {
          await authority.confirmEmail({ did: row.did, email });
          return {};
        },
      );
    },
    async requestEmailUpdate(actor) {
      return await requestEmailUpdate(actor);
    },
    async requestEmailUpdateForBrowser(actor) {
      return await requestEmailUpdate(actor, { exposeChallengeId: true });
    },
    async updateEmail(actor, input, options) {
      return await performEmailUpdate(actor, input, options);
    },
    async updateEmailForBrowser(actor, input) {
      return await operations.updateEmail(actor, input, {
        exposeChallengeId: true,
      });
    },
    async requestBackupEmail(actor, input) {
      return await requestBackupEmail(actor, input);
    },
    async requestBackupEmailForBrowser(actor, input) {
      return await requestBackupEmail(actor, input, {
        exposeChallengeId: true,
      });
    },
    async confirmBackupEmail(actor, { email, token }) {
      const row = await principal(actor, true);
      email = await assertEmailAvailable(email, row.did, {
        purpose: "backup",
      });
      return commitProof(token, "backup-add", { did: row.did, email }, () =>
        authority.addBackupEmail(row.did, email),
      );
    },
    async removeBackupEmail(actor, { email }) {
      const row = await principal(actor, true);
      email = normalizeEmail(email);
      await authority.removeBackupEmail(row.did, email);
      return {};
    },
    // A recent session is the proof for both password changes; an account
    // without a password has no current one to give.
    async setPassword(actor, { password }) {
      const row = await principal(actor, true);
      await db.transact(async () => {
        await legacy.setPassword(row.did, password);
        await revokeAccount(row.did, { credentials: true });
      });
      return { reauthenticationRequired: true };
    },
    async removePassword(actor) {
      const row = await principal(actor, true);
      await db.transact(async () => {
        await legacy.removePassword(row.did);
        await revokeAccount(row.did, { credentials: true });
      });
      return { reauthenticationRequired: true };
    },
    async adminUpdateEmail(actor, { did, email }) {
      const who = requireAdmin(actor);
      // Admin control can repair authority, but is not proof of mailbox ownership.
      return changeEmailAuthority(did, email, {
        recovery: true,
        verified: false,
        actor: who,
        authorizeChange: actor.authorizeChange,
        hostScoped: actor.hostScoped,
      });
    },
    async adminUpdatePassword(actor, { did, password }) {
      const who = requireAdmin(actor);
      await db.transact(async () => {
        await authorizeAccount(actor, did, "admin-password-set");
        await account(did);
        await legacy.setPassword(did, password);
        await revokeAccount(did, {
          credentials: true,
          preserveBrowserSessions: actor.hostScoped,
        });
        await db.set(
          "security:events",
          randomUUID(),
          adminAuditEvent("admin-password-set", did, who),
        );
      });
      return {};
    },
    /** Deactivates or reactivates an account and never schedules a deletion.
     * `changed` is false when the account already had the status, which is judged
     * under the admission: an unfinished operation could still change it. Not
     * wrapped in `serialized`: `setStatus` admits the operation under the kind
     * and request that the reconciler resumes. */
    async adminSetStatus(actor, { did, status }) {
      const who = requireAdmin(actor);
      if (!["active", "deactivated"].includes(status))
        throw fail(400, "InvalidStatus", "Invalid status");
      const deactivating = status === "deactivated";
      const change = deactivating ? "admin-deactivate" : "admin-reactivate";
      // Also before admission, which waits for and tells of other operations.
      await authorizeAccount(actor, did, change);
      const current = await accounts.get(did);
      if (!current || ["deleted", "departed"].includes(current.status))
        throw fail(404, "AccountNotFound", "Account not found");
      const revocation = { preserveBrowserSessions: actor.hostScoped };
      const unchanged = new Error("The account already has this status");
      let admitted = false;
      const confirm = async (recordPending) => {
        await db.transact(async () => {
          await authorizeAccount(actor, did, change);
          const { operationId, resumed } = ownership.currentClaim;
          const row = await accounts.storage.getByDid(did);
          if (!["active", "deactivated"].includes(row?.status))
            throw fail(
              409,
              "AccountUnavailable",
              "Only an active or deactivated account can change status",
            );
          if (!resumed && row.status === status) throw unchanged;
          if (!deactivating) await assertMayReactivate(row);
          await recordPending();
          // The worker can finish the operation, and it ends no session.
          if (deactivating) await revokeAccount(did, revocation);
          // One record for each operation, also when the account's user began it
          // or an administrator repeats it.
          const key = `status:${operationId}`;
          if (!(await db.get("security:events", key)))
            await db.set(
              "security:events",
              key,
              adminAuditEvent(change, did, who, { operationId }),
            );
        });
        admitted = true;
        return true;
      };
      try {
        await accounts.setStatus(did, status, { confirm });
      } catch (error) {
        if (error === unchanged) return { changed: false };
        if (!admitted) throw error;
        // The change is saved, and the worker finishes it. The failure's own
        // text would read as a refusal, or as the administrator's own mistake,
        // such as a refused password.
        const madeMeanwhile = actor.hostScoped
          ? "session of the account"
          : "sign-in";
        const lastStep = deactivating
          ? ` After that, use "Revoke all sessions" to end any ${madeMeanwhile} made meanwhile.`
          : "";
        if (await ownership.pendingExternal(did))
          throw fail(
            409,
            "OperationRecoveryRequired",
            `The PDS did not confirm the change. Authorize its recovery, then repeat the change.${lastStep}`,
          );
        // Not a 5xx, whose text the client never sees.
        throw fail(
          409,
          "OperationPending",
          `The change is saved but not finished, and Entryway keeps trying. Repeat it later to check.${lastStep}`,
        );
      }
      // Ends the sign-ins made while the PDS was being told.
      if (deactivating) await revokeAccount(did, revocation);
      return { changed: true };
    },
    /** Ends every session and grant; the passwords stay. A PDS operator's
     * request also leaves the person's browser sign-in. */
    async adminRevokeSessions(actor, { did }) {
      const who = requireAdmin(actor);
      await db.transact(async () => {
        await authorizeAccount(actor, did, "admin-sessions-revoked");
        await account(did);
        await revokeAccount(did, {
          preserveBrowserSessions: actor.hostScoped,
        });
        await db.set(
          "security:events",
          randomUUID(),
          adminAuditEvent("admin-sessions-revoked", did, who),
        );
      });
      return {};
    },
  };
  for (const name of ["updateEmail", "confirmBackupEmail", "removeBackupEmail"])
    operations[name] = serialized(operations[name]);
  operations.confirmEmail = serialized(operations.confirmEmail);
  operations.setPassword = serialized(operations.setPassword);
  operations.removePassword = serialized(operations.removePassword);
  for (const [name, change] of [
    ["adminUpdateEmail", "admin-email-change"],
    ["adminUpdatePassword", "admin-password-set"],
    ["adminRevokeSessions", "admin-sessions-revoked"],
  ]) {
    const admitted = serialized(operations[name]);
    operations[name] = async (actor, input) => {
      requireAdmin(actor);
      // Also before admission, which waits for and tells of other operations.
      await authorizeAccount(actor, input.did, change);
      return admitted(actor, input);
    };
  }
  return operations;
}

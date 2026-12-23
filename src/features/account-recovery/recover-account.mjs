import { randomBytes } from "node:crypto";
import { fail, normalizeEmail } from "../../accounts/security-primitives.mjs";
import { accountTakenDown, isTakenDown } from "../../accounts/takedown.js";

const SET_EMAIL = "recovery-set-email";
const assertUnconfirmed = (row) => {
  if (row.emailVerified !== false)
    throw fail(
      409,
      "EmailConfirmed",
      "This account's email is already confirmed, so it cannot be set here. Sign in to change it in account settings, or contact support if you cannot sign in.",
    );
};

export function createAccountRecovery({
  db,
  proofs,
  authority,
  accounts,
  legacy,
  changeEmailAuthority,
}) {
  const {
    account,
    assertEmailAvailable,
    ownership,
    pendingEmail,
    rate,
    issue,
    commitProof,
    revokeAccount,
    serialized,
  } = proofs;
  const operations = {
    async requestPasswordReset({ email }) {
      email = normalizeEmail(email);
      const rows = await accounts.storage.listByEmail(email);
      // A reset token is DID-bound, so a shared email cannot choose an account
      // here (TECH-783). It gets the same reply as an unknown email (TECH-733).
      const row = rows.length === 1 ? rows[0] : null;
      const binding =
        row && row.emailVerified === undefined
          ? await accounts.storage.getVerifiedBinding(row.did)
          : null;
      const verified =
        row?.emailVerified === true ||
        (row?.emailVerified === undefined &&
          binding?.email === email &&
          (await accounts.storage.isVerifiedUserEmail({
            userId: binding.userId,
            email,
          })));
      if (
        !row ||
        !verified ||
        ["deleted", "provisioning", "departed"].includes(row.status)
      ) {
        await rate(email);
        return {};
      }
      return await issue(
        "password-reset",
        row,
        email,
        {},
        { deferDelivery: true },
      );
    },
    async resetPassword({ token, password }) {
      // Validate before consuming so a typo in password policy does not burn proof.
      if (
        typeof password !== "string" ||
        password.length < 12 ||
        password.length > 256
      )
        throw fail(
          400,
          "InvalidPassword",
          "Password must contain 12 to 256 characters",
        );
      await commitProof(token, "password-reset", {}, async (proof) => {
        await legacy.setPassword(proof.did, password);
        await revokeAccount(proof.did, { credentials: true });
      });
      return {};
    },
    async requestRecovery({ email }, { exposeChallengeId = false } = {}) {
      email = normalizeEmail(email);
      const backup = await authority.backupOwner(email);
      if (!backup) {
        await rate(email);
        return {};
      }
      const row = await accounts.get(backup.did);
      if (
        !row ||
        ["deleted", "provisioning", "departed"].includes(row.status) ||
        isTakenDown(row)
      ) {
        await rate(email);
        return {};
      }
      return await issue(
        "recovery-backup",
        row,
        email,
        {},
        {
          exposeChallengeId,
          deferDelivery: true,
        },
      );
    },
    async requestRecoveryForBrowser(input) {
      const issued = await operations.requestRecovery(input, {
        exposeChallengeId: true,
      });
      return {
        challengeId:
          issued.challengeId ?? randomBytes(18).toString("base64url"),
      };
    },
    async completeRecovery(
      { token, newEmail },
      { exposeChallengeId = false } = {},
    ) {
      const pending = await commitProof(
        token,
        "recovery-backup",
        {},
        async (proof) => {
          const backup = await authority.backupOwner(proof.email);
          if (
            backup?.did !== proof.did ||
            isTakenDown(await accounts.get(proof.did))
          )
            throw fail(400, "InvalidToken", "Backup email is no longer valid");
          return authority.reservePendingEmail({
            did: proof.did,
            email: normalizeEmail(newEmail),
            recovery: true,
            backupEmail: proof.email,
            expiresAt: Date.now() + 600_000,
          });
        },
      );
      const issued = await issue(
        "recovery-new-email",
        pending.row,
        pending.email,
        {},
        { exposeChallengeId },
      );
      return {
        pending: true,
        ...(issued.challengeId ? { challengeId: issued.challengeId } : {}),
      };
    },
    async completeRecoveryForBrowser(input) {
      return await operations.completeRecovery(input, {
        exposeChallengeId: true,
      });
    },
    async completeRecoveryEmail({ token }) {
      return commitProof(token, "recovery-new-email", {}, async (proof) => {
        const pending = await pendingEmail(proof.did);
        if (!pending?.recovery || pending.email !== proof.email)
          throw fail(
            400,
            "InvalidToken",
            "Recovery request has expired or changed",
          );
        const backup = await authority.backupOwner(pending.backupEmail);
        if (
          backup?.did !== proof.did ||
          isTakenDown(await accounts.get(proof.did))
        )
          throw fail(400, "InvalidToken", "Backup email is no longer valid");
        return changeEmailAuthority(proof.did, proof.email, { recovery: true });
      });
    },
    // The proof is the main password typed on Entryway's own page. Apps give
    // their session tokens to the PDS, so no token may start or finish this.
    async startSetEmail({ identifier, password, email, deviceId }) {
      if (identifier.includes("@"))
        throw fail(
          400,
          "InvalidRequest",
          "Enter your handle, such as you.example.org, or your DID.",
        );
      email = normalizeEmail(email);
      const { account: row, passwordRevision } = await legacy.authenticate(
        identifier,
        password,
        { allowDeactivated: true, mainPasswordOnly: true },
      );
      assertUnconfirmed(row);
      const issued = await ownership.accountStep(
        row.did,
        { kind: "security:startSetEmail", request: { did: row.did, email } },
        async () => {
          const current = await account(row.did);
          if (isTakenDown(current)) throw accountTakenDown();
          assertUnconfirmed(current);
          await legacy.assertPasswordCurrent(current.did, passwordRevision);
          if (email !== current.email)
            await assertEmailAvailable(email, current.did, {
              purpose: "pending",
              allowSameOwnerActiveMigrationReservation: true,
            });
          return issue(
            SET_EMAIL,
            current,
            email,
            { deviceId },
            { exposeChallengeId: true },
          );
        },
      );
      if (!issued.challengeId)
        throw fail(
          409,
          "IdentityChanged",
          "This account changed. Start again.",
        );
      return { challengeId: issued.challengeId };
    },
    async completeSetEmail({ token, deviceId }) {
      // Another browser neither completes this nor spends its guesses.
      const challenge = await db.get(
        "security:challenges",
        token.split(".")[0],
      );
      if (
        challenge?.purpose !== SET_EMAIL ||
        challenge.data?.deviceId !== deviceId
      )
        throw fail(400, "InvalidToken", "Invalid or already used token");
      return commitProof(
        token,
        SET_EMAIL,
        { did: challenge.did },
        async (proof) => {
          const row = await account(proof.did);
          if (isTakenDown(row)) throw accountTakenDown();
          // Confirming the address on file does not void this code, so check again.
          assertUnconfirmed(row);
          if (row.email === proof.email) {
            await authority.confirmEmail({ did: row.did, email: row.email });
            return { email: row.email, changed: false };
          }
          await changeEmailAuthority(row.did, proof.email);
          return { email: proof.email, changed: true };
        },
      );
    },
  };
  operations.completeRecovery = serialized(operations.completeRecovery);
  operations.resetPassword = serialized(operations.resetPassword);
  operations.completeRecoveryEmail = serialized(
    operations.completeRecoveryEmail,
  );
  operations.completeSetEmail = serialized(operations.completeSetEmail);
  return operations;
}

import { fail } from "../../accounts/security-primitives.mjs";

const PURPOSE = "account-delete-later";
const DAY = 86_400_000;
/** The waiting times a user can choose, in days. */
export const DELETION_DELAYS = [7, 30, 90];

/** Deleting later needs the same proof as deleting now: a code sent to the
 * account's email, and the main password if there is one. The date is stored
 * with the code and reaches the account only when that code is entered. */
export function createScheduledDeletion({
  db,
  proofs,
  accounts,
  oauth,
  legacy,
}) {
  const { principal, issue, commitProof, currentPassword, matchesProof } =
    proofs;
  return {
    async scheduledDeletionDate(actor, challengeId) {
      const row = await principal(actor);
      const challenge = challengeId
        ? await db.get("security:challenges", String(challengeId))
        : null;
      if (
        challenge?.purpose !== PURPOSE ||
        challenge.did !== row.did ||
        typeof challenge.data?.deleteAfter !== "string"
      )
        return null;
      return challenge.data.deleteAfter;
    },
    async requestScheduledDeletion(actor, { days }) {
      const row = await principal(actor);
      if (!DELETION_DELAYS.includes(days))
        throw fail(400, "InvalidRequest", "Choose when to delete the account");
      // Checked again when the code is entered; here it saves a useless mail.
      await accounts.assertNoMigration(row.did);
      const deleteAfter = new Date(Date.now() + days * DAY).toISOString();
      const { challengeId } = await issue(
        PURPOSE,
        row,
        row.email,
        { deleteAfter },
        { exposeChallengeId: true },
      );
      if (!challengeId)
        throw fail(
          409,
          "IdentityChanged",
          "This account changed. Start again.",
        );
      return { challengeId, deleteAfter };
    },
    async scheduleDeletion(actor, { token, password }) {
      const row = await principal(actor);
      const challenge = await db.get(
        "security:challenges",
        String(token ?? "").split(".")[0],
      );
      if (challenge?.purpose !== PURPOSE || challenge.did !== row.did)
        throw fail(400, "InvalidToken", "Invalid or already used token");
      await currentPassword(row, password);
      const { deleteAfter } = challenge.data;
      // The form sent again after it succeeded, also a double click whose
      // second request waited for the first: the date is already saved.
      const saved = async () => {
        const [used, current] = await Promise.all([
          db.get("security:challenges", challenge.id),
          accounts.get(row.did),
        ]);
        return Boolean(
          used?.consumedAt &&
          matchesProof(used, token) &&
          current?.status === "deactivated" &&
          current.deleteAfter === deleteAfter,
        );
      };
      if (await saved()) return { deleteAfter };
      await accounts
        .setStatus(row.did, "deactivated", {
          deleteAfter,
          // Under the account's lock, before the PDS or the account changes.
          // The code, the end of connected apps' access, app-password removal
          // and the pending status journal commit together, so an interruption
          // right after confirmation is always recoverable. The browser session
          // that proved the mailbox stays, so the user can reactivate.
          confirm: (recordPending) =>
            commitProof(
              token,
              PURPOSE,
              { did: row.did, email: row.email },
              async () => {
                await oauth.stores.revokeAllGrants(row.did);
                await legacy.revokeAccount(row.did, { credentials: true });
                await recordPending();
                return true;
              },
            ),
        })
        .catch(async (error) => {
          if (error.error !== "InvalidToken" || !(await saved())) throw error;
        });
      return { deleteAfter };
    },
  };
}

import { randomUUID } from "node:crypto";
import { DomainError } from "../../accounts/errors.js";
import { accountTakenDown, isTakenDown } from "../../accounts/takedown.js";
import { HttpError } from "../../http/http-error.mjs";

export function createDeletionAuthorization({
  db,
  proofs,
  authority,
  accounts,
}) {
  const {
    account,
    principal,
    issue,
    commitProof,
    revokeAccount,
    currentPassword,
    serialized,
    ownership,
    requireAdmin,
  } = proofs;
  const completeDeletion = async (did) => {
    await authority.clearDeletedAccountRecovery(did);
    await db.delete("security:deletion-authorizations", did);
  };
  /** On the caller's transaction: ends every credential and records the
   * operation that the reconciler must finish. */
  const authorizeDeletion = async (did) => {
    const { operationId } = ownership.currentClaim;
    await revokeAccount(did, { credentials: true });
    await db.set("security:deletion-authorizations", did, { operationId });
    await ownership.checkpoint("deletion-authorized", { did });
    return operationId;
  };
  /** Finishes the saved deletion, or the one `authorize` admits. */
  const finishDeletion = async (did, authorize) => {
    const authorization = await db.get("security:deletion-authorizations", did);
    if (!authorization) await authorize();
    else if (authorization.operationId !== ownership.currentClaim.operationId)
      throw new DomainError(
        "OperationPending",
        409,
        "The saved deletion belongs to another operation",
      );
    await accounts.deleteAccount(did);
    // Production account deletion invokes this feature-owned finalizer in its
    // row/journal transaction. Keep cleanup idempotent for an already-deleted
    // account and the narrow account-authority test implementation.
    await db.transact(() => completeDeletion(did));
    return {};
  };
  /** Whether an operator's deletion has anything left to do. */
  const operatorMayDelete = async (did) => {
    await accounts.assertNoMigration(did);
    const row = await accounts.get(did);
    if (!row || row.status === "departed")
      throw new HttpError(404, "AccountNotFound", "Account not found");
    if (row.status === "deleted") return false;
    if (row.status === "provisioning")
      throw new HttpError(
        409,
        "AccountUnavailable",
        "This account is not set up yet",
      );
    // The DID may have left: the copy here could be the only complete one.
    if (await accounts.readCurrentDepartureHold(did))
      throw new HttpError(
        409,
        "DepartureHeld",
        "Resolve this account's departure hold first",
      );
    return true;
  };
  const issueDeletionProof = async (
    actor,
    { exposeChallengeId = false } = {},
  ) => {
    const row = await principal(actor);
    return await issue(
      "account-delete",
      row,
      row.email,
      {},
      {
        exposeChallengeId,
      },
    );
  };
  accounts.setDeletionFinalizer?.(completeDeletion);
  const operations = {
    async requestAccountDelete(actor) {
      return await issueDeletionProof(actor);
    },
    async requestAccountDeleteForBrowser(actor) {
      return await issueDeletionProof(actor, { exposeChallengeId: true });
    },
    async deleteAccount({ did, token, password }) {
      return await finishDeletion(did, async () => {
        const row = await account(did);
        // Only a deletion confirmed before the takedown may finish.
        if (isTakenDown(row)) throw accountTakenDown();
        await currentPassword(row, password);
        await commitProof(
          token,
          "account-delete",
          { did, email: row.email },
          () => authorizeDeletion(did),
        );
      });
    },
    /** An operator's deletion. Ignores a takedown, as the stock method does. */
    async adminDeleteAccount(actor, { did }) {
      requireAdmin(actor);
      // Checked before admission so that a refusal adds no operation row.
      if (!(await operatorMayDelete(did))) return {};
      let started = false;
      const authorize = async () => {
        // Taking over a pending operation that has no saved authorization means
        // a scheduled deletion had already started: it is joined as it is, so
        // the call ends no credential and adds no record.
        if (ownership.currentClaim.resumed) {
          started = true;
          return;
        }
        await db.transact(async () => {
          if (!(await operatorMayDelete(did))) return;
          const operationId = await authorizeDeletion(did);
          await db.set("security:events", randomUUID(), {
            type: "admin-delete",
            did,
            operationId,
            at: new Date(),
          });
        });
        started = true;
      };
      try {
        return await ownership.accountStep(
          did,
          { kind: "delete", request: {} },
          () => finishDeletion(did, authorize),
        );
      } catch (error) {
        // Entryway's own refusals say what to do. Once the deletion is
        // authorized, any other failure is the PDS's and must not look like the
        // operator's: a PDS that refuses the stored password answers 401.
        if (
          error instanceof DomainError ||
          !(started || (await db.get("security:deletion-authorizations", did)))
        )
          throw error;
        throw new HttpError(
          503,
          "PdsDeletionPending",
          "The PDS has not confirmed the deletion",
        );
      }
    },
  };
  operations.deleteAccount = serialized(operations.deleteAccount);
  operations.reconcileDeletions = async () => {
    const results = [];
    for (const { key: did, value: nomination } of await db.list(
      "security:deletion-authorizations",
    )) {
      try {
        await ownership.resumePending(
          did,
          nomination.operationId,
          { kind: "delete", request: {}, completeOnReturn: true },
          async () => {
            const current = await db.get(
              "security:deletion-authorizations",
              did,
            );
            if (current?.operationId !== nomination.operationId)
              throw Object.assign(
                new Error("The nominated deletion is no longer pending"),
                { code: "OperationNoLongerPending" },
              );
            await operations.deleteAccount({ did });
          },
        );
        results.push({ did, status: "complete" });
      } catch (error) {
        if (error.code === "OperationNoLongerPending") continue;
        results.push({
          did,
          status: "pending",
          error: error.error ?? error.code ?? error.name,
        });
      }
    }
    return results;
  };
  return operations;
}

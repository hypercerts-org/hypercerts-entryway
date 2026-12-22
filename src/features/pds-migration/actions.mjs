import { renderMigrationResult } from "#entryway-ssr/pds-migration";
import { page } from "../../ui/html.mjs";
import { HttpError } from "../../http/http-error.mjs";

/** The browser console cannot start a move or choose a destination. It only
 * continues the move already saved for the account. */
export function createMigrationActions({ migration, console }) {
  return {
    "migration-confirm": async ({
      res,
      account,
      browser,
      principal,
      value,
    }) => {
      console.needed();
      if (!migration)
        throw new HttpError(
          503,
          "NotAvailable",
          "Data server migration is not available",
        );
      const operationId = value("operationId");
      const saved = await migration.status(principal, { did: account.did });
      const continuing =
        saved &&
        saved.id === operationId &&
        saved.phase !== "refused" &&
        (saved.phase !== "complete" || account.pdsId === saved.targetPdsId);
      if (!continuing)
        throw new HttpError(
          409,
          "OperationConflict",
          "Saved migration changed",
        );
      const pdsId = saved.targetPdsId;
      try {
        await migration.resumeForBrowser(principal, {
          did: account.did,
          pdsId,
          operationId,
        });
      } catch (failure) {
        const current = await migration.status(principal, { did: account.did });
        if (
          !current ||
          ["complete", "refused"].includes(current.phase) ||
          current.id !== operationId ||
          current.targetPdsId !== pdsId
        )
          throw failure;
        const recovery = await migration.pendingRecovery(account.did);
        return page(
          res,
          "Data server migration is pending",
          renderMigrationResult({
            pending: true,
            required: recovery?.state === "dispatched",
            did: account.did,
            handle: account.handle,
            target: pdsId,
            operationId,
            csrf: browser.csrf,
          }).body,
          409,
          { layout: "settings" },
        );
      }
      return page(
        res,
        "Data server migration complete",
        renderMigrationResult({
          pending: false,
          required: false,
          did: account.did,
          handle: account.handle,
          target: pdsId,
          operationId: "",
          csrf: browser.csrf,
        }).body,
        200,
        { layout: "settings" },
      );
    },
  };
}

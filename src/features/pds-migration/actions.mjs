import {
  renderMigrationConfirmation,
  renderMigrationResult,
} from "#entryway-ssr/pds-migration";
import { page } from "../../ui/html.mjs";
import { HttpError } from "../../http/http-error.mjs";

export function createMigrationActions({ migration, console, accounts }) {
  const perform =
    (action) =>
    async ({
      res,
      account,
      browser,
      principal,
      accountContext,
      value,
      token,
    }) => {
      console.needed();
      if (!migration)
        throw new HttpError(
          503,
          "NotAvailable",
          "Data server migration is not available",
        );
      const requestedId = value("pdsId");
      const saved =
        action === "migration-confirm"
          ? await migration.status(principal, { did: account.did })
          : null;
      const continuing =
        saved &&
        saved.targetPdsId === requestedId &&
        (!["complete", "refused"].includes(saved.phase) ||
          (saved.phase === "complete" && account.pdsId === requestedId));
      const choices = await accounts.placement.choices();
      const target = continuing
        ? { id: saved.targetPdsId }
        : choices.find(
            (pds) => pds.id === requestedId && pds.id !== account.pdsId,
          );
      if (!target)
        throw new HttpError(
          400,
          "InvalidPds",
          "Choose an available destination data server",
        );
      if (action === "migration-request") {
        const issued = await migration.requestMigrationForBrowser(principal, {
          pdsId: target.id,
        });
        return page(
          res,
          "Confirm data server migration",
          renderMigrationConfirmation({
            csrf: browser.csrf,
            did: accountContext.did,
            handle: account.handle,
            pdsId: target.id,
            target: target.url,
            challengeId: issued.challengeId ?? "",
          }).body,
          200,
          { layout: "standalone", theme: "hypercerts" },
        );
      }
      const operationId = value("operationId");
      try {
        if (operationId)
          await migration.resumeForBrowser(principal, {
            did: account.did,
            pdsId: target.id,
            operationId,
          });
        else
          await migration.importAccount(principal, {
            did: account.did,
            pdsId: target.id,
            token: value("challengeId")
              ? `${value("challengeId")}.${token()}`
              : undefined,
          });
      } catch (failure) {
        const saved = await migration.status(principal, { did: account.did });
        if (
          !saved ||
          ["complete", "refused"].includes(saved.phase) ||
          (operationId &&
            (saved.id !== operationId || saved.targetPdsId !== target.id))
        )
          throw failure;
        const recovery = await migration.pendingRecovery(account.did);
        const required = recovery?.state === "dispatched";
        return page(
          res,
          "Data server migration is pending",
          renderMigrationResult({
            pending: true,
            required,
            did: account.did,
            handle: account.handle,
            target: saved.targetPdsId,
            pdsId: saved.targetPdsId,
            operationId: saved.id,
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
          target: target.url ?? target.id,
          pdsId: target.id,
          operationId: "",
          csrf: browser.csrf,
        }).body,
        200,
        { layout: "settings" },
      );
    };
  return {
    "migration-request": perform("migration-request"),
    "migration-confirm": perform("migration-confirm"),
  };
}

import { page } from "../../ui/html.mjs";
import {
  renderDeleteConfirmation,
  renderDeleteResult,
} from "#entryway-ssr/account-deletion";
import { HttpError } from "../../http/http-error.mjs";
import { retryableCodeFailures } from "../../http/recent-login.mjs";

const confirmHandle = (value, account) => {
  if (value("confirm") !== account.handle)
    throw new HttpError(
      400,
      "ConfirmationRequired",
      "Handle confirmation did not match",
    );
};

// 2027-01-22 10:15 UTC
const stamp = (iso) => `${iso.replace("T", " ").slice(0, 16)} UTC`;

// What the user sees after a failed entry, and which field it is about. A
// rate limit is about neither.
const retryMessages = {
  InvalidPassword: {
    field: "password",
    message: "The password is wrong. Enter your main password again.",
  },
  InvalidToken: {
    field: "token",
    message:
      "The code is wrong or was already used. Check it and try again. If it still fails, return to account settings and schedule the deletion again to get a new code.",
  },
  RateLimitExceeded: {
    message:
      "Too many attempts. Wait a few minutes, then return to account settings and schedule the deletion again to get a new code.",
  },
};
const retryable = (error) =>
  retryableCodeFailures.has(error.error) || error.error === "InvalidPassword";

export function createDeletionActions({ security, console, accounts }) {
  const codeStep = (
    res,
    { browser, accountContext, account, passwordEnabled },
    { challengeId, scheduled = false, when, error },
  ) =>
    page(
      res,
      scheduled ? "Confirm scheduled deletion" : "Confirm account deletion",
      renderDeleteConfirmation({
        csrf: browser.csrf,
        did: accountContext.did,
        handle: account.handle,
        challengeId,
        passwordEnabled,
        scheduled,
        ...(when ? { when } : {}),
        ...(error ? { error: error.message, errorField: error.field } : {}),
      }).body,
      error?.status ?? 200,
      { layout: "standalone", theme: "hypercerts" },
    );
  return {
    delete: async (ctx) => {
      const { account, principal, value } = ctx;
      console.needed();

      confirmHandle(value, account);
      const issued = await security.requestAccountDeleteForBrowser(principal);
      const state = await security.summary(principal);
      return codeStep(
        ctx.res,
        { ...ctx, passwordEnabled: state.passwordEnabled },
        {
          challengeId: issued.challengeId ?? "",
        },
      );
    },
    "delete-confirm": async ({ req, res, account, value, token }) => {
      console.needed();

      confirmHandle(value, account);
      await security.deleteAccount({
        did: account.did,
        token: `${value("challengeId")}.${token()}`,
        password: String(req.body.password ?? "") || undefined,
      });
      return page(res, "Test account deleted", renderDeleteResult().body, 200, {
        layout: "settings",
      });
    },
    "delete-later": async (ctx) => {
      const { account, principal, value } = ctx;
      console.needed();

      confirmHandle(value, account);
      const issued = await security.requestScheduledDeletion(principal, {
        days: Number(value("days")),
      });
      const state = await security.summary(principal);
      return codeStep(
        ctx.res,
        { ...ctx, passwordEnabled: state.passwordEnabled },
        {
          challengeId: issued.challengeId,
          scheduled: true,
          when: stamp(issued.deleteAfter),
        },
      );
    },
    "delete-later-confirm": async (ctx) => {
      const { req, res, account, principal, value, token } = ctx;
      console.needed();

      confirmHandle(value, account);
      const challengeId = value("challengeId");
      let scheduled;
      try {
        scheduled = await security.scheduleDeletion(principal, {
          token: `${challengeId}.${token()}`,
          password: String(req.body.password ?? "") || undefined,
        });
      } catch (error) {
        if (error.error === "ExpiredToken")
          throw new HttpError(
            400,
            "ExpiredToken",
            "This code has expired and nothing was changed. Return to account settings and schedule the deletion again to get a new code.",
          );
        if (!retryable(error)) throw error;
        // A used code with a change waiting for recovery is not a wrong code.
        if (await accounts.ownership?.pendingExternal(account.did)) throw error;
        const [state, deleteAfter] = await Promise.all([
          security.summary(principal),
          security.scheduledDeletionDate?.(principal, challengeId),
        ]);
        return codeStep(
          res,
          { ...ctx, passwordEnabled: state.passwordEnabled },
          {
            challengeId,
            scheduled: true,
            ...(deleteAfter ? { when: stamp(deleteAfter) } : {}),
            error: { ...retryMessages[error.error], status: error.status },
          },
        );
      }
      return page(
        res,
        "Deletion scheduled",
        renderDeleteResult({
          when: stamp(scheduled.deleteAfter),
          did: account.did,
        }).body,
        200,
        { layout: "settings" },
      );
    },
  };
}

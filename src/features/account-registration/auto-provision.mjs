import { flowLoginHints } from "../../accounts/rules.js";
import {
  assignHandle,
  effectiveHandleMode,
  isHandleGenerationFailure,
} from "./handle-selection.mjs";

const COLLISION_ATTEMPTS = 3;

/** The page message and status for a creation that failed. A request that may
 * have reached a data server is saved for operator recovery and says so. Only
 * an error that carries an HTTP status has a message written for users; any
 * other failure gets a generic one. */
export async function creationFailure(accounts, email, error) {
  const pending = await accounts.ownership.pendingExternal(`email:${email}`);
  const hasStatus = error?.status >= 400 && error.status < 600;
  return {
    message:
      pending?.state === "dispatched"
        ? "Account setup is saved and waiting for operator recovery. Contact the service operator; retrying alone cannot resolve this pending request."
        : hasStatus
          ? error.message
          : "Account setup could not be completed. Try again.",
    status: hasStatus ? error.status : 503,
  };
}

/** Creates the account of a verified, unregistered email with a generated
 * handle when the signup needs no input from the user: the handle mode is
 * `random`, no invite code is required, and the data server is not a choice
 * (exactly one is eligible). Returns `null` when the signup form must be shown
 * instead, `{ row }` for the created account, or `{ error, status, unassigned }` when
 * creation failed. Creation is the ordinary `accounts.create` path, so custody
 * and transaction invariants are the form's own. */
export function createRandomHandleProvisioner({
  db,
  flows,
  config,
  accounts,
  defaultHandleMode,
}) {
  return async function provision({ flow, browser, identity }) {
    if (
      (await effectiveHandleMode({ flow, config, defaultHandleMode })) !==
        "random" ||
      config.inviteCodeRequired ||
      !flow.authEmail
    )
      return null;
    const email = flow.authEmail;
    // Anything already known for this email (an unfinished setup, a departed
    // or deleted account) is for the form to explain, not for an automatic
    // creation to decide.
    if (
      (await accounts.storage.listByEmail(email)).length > 0 ||
      (await accounts.pendingRegistration(email))
    )
      return null;
    const choices = await accounts.placement.choices();
    const pdsId = choices.length === 1 ? choices[0].id : undefined;
    if (!pdsId || (await accounts.selectRegistrationPds()) !== pdsId)
      return null;
    // An application asking for a particular account can only get that one.
    if (flowLoginHints(flow).length > 0) return null;
    const inviteCode =
      (await db.get("entryway:invite-reservations", email))?.code ?? undefined;
    const registrationIdentity = {
      kind: "better-auth",
      userId: identity.userId,
      email,
      emailVerified: true,
    };
    // The handle is the one stored on the flow, so the form and a later retry
    // use the handle this attempt tried; a taken one is replaced.
    let failure;
    let handle;
    for (let attempt = 0; attempt < COLLISION_ATTEMPTS; attempt += 1) {
      try {
        handle = await assignHandle({
          db,
          flows,
          accounts,
          config,
          flow,
          browser,
          replacing: handle,
        });
        return {
          row: await accounts.create({
            email,
            handle,
            pdsId,
            pdsSelection: "implicit",
            inviteCode,
            registrationIdentity,
          }),
        };
      } catch (error) {
        // A domain that cannot host handles is the operator's to fix.
        if (error?.error === "InvalidHandleDomain") throw error;
        failure = error;
        // Another signup took the handle between the check and the creation.
        if (error?.error !== "HandleNotAvailable") break;
      }
    }
    const { message, status } = await creationFailure(accounts, email, failure);
    // `unassigned`: no free handle was found, so the form must offer a retry
    // and not look for a handle again under that message.
    return {
      error: message,
      status,
      unassigned: isHandleGenerationFailure(failure),
    };
  };
}

import { randomBytes } from "node:crypto";
import { renderSignup } from "#entryway-ssr/account-registration";
import { registrationAccountForEmail } from "./create-account.js";
import {
  assignHandle,
  effectiveHandleMode,
  hintedHandle,
  isHandleGenerationFailure,
} from "./handle-selection.mjs";
import { handlePickerScript } from "./handle-picker-script.mjs";
import {
  createPendingArrivalGuard,
  pendingArrivalMessage,
} from "../../accounts/pending-arrival.js";
const signupState = (recoveryRequired, retry, assigned, unassigned) => {
  if (recoveryRequired)
    return {
      intro:
        "Your account setup is saved and waiting for operator recovery. Contact the service operator; retrying alone cannot resolve an uncertain server request. Your saved identity and data server will be preserved.",
      button: "Waiting for operator recovery",
    };
  if (retry)
    return {
      intro:
        "Your account setup is unfinished. Retry the saved handle and data server.",
      button: "Retry account setup",
    };
  if (unassigned)
    return {
      intro:
        "Your email is verified. We could not pick a handle for you just now. Try again.",
      button: "Try again",
    };
  if (assigned)
    return {
      intro:
        "Your email is verified. A handle was picked for you. Choose where your data will live.",
      button: "Create account",
    };
  return {
    intro: "Your email is verified. Choose where your data will live.",
    button: "Create account",
  };
};

const departedReturnMessage =
  "This email belongs to an account that moved away from this service. You can bring that account back with an incoming migration; a new account cannot be created with this email.";

const createTitle = "Create your account";

export function createSignupForm({
  db,
  flows,
  config,
  accounts,
  defaultHandleMode,
}) {
  /** The page title and body for a verified email: the signup form, or a
   * notice leading to /incoming. `error` is shown above a refused creation and
   * `handle` (a bare name) prefills the handle field. `policy` holds what the
   * page needs beyond the defaults: the nonce for the handle script. */
  const signupForm = async (
    flow,
    browser,
    { error = "", handle: prefilledHandle, unassigned: noHandle = false } = {},
  ) => {
    const base = { flow: flow.id, csrf: browser.csrf, error };
    // Departed accounts are history: their owner returns them through incoming
    // migration and can never register this email again. Several departed
    // accounts may share it, so check them before the single-account lookup.
    const rows = flow.authEmail
      ? await accounts.storage.listByEmail(flow.authEmail)
      : [];
    if (rows.length > 0 && rows.every((row) => row.status === "departed"))
      return {
        title: "Return your account",
        body: renderSignup({ ...base, pendingArrival: departedReturnMessage })
          .body,
      };
    const account = flow.authEmail
      ? await registrationAccountForEmail(accounts.storage, flow.authEmail)
      : null;
    // An unfinished incoming arrival is not an unfinished signup: never offer
    // to "retry" or complete it here.
    if (await createPendingArrivalGuard(accounts.storage).isPending(account))
      return {
        title: createTitle,
        body: renderSignup({ ...base, pendingArrival: pendingArrivalMessage })
          .body,
      };
    const attempt = flow.authEmail
      ? await accounts.ownership?.pendingExternal(`email:${flow.authEmail}`)
      : null;
    const pending =
      account ??
      (flow.authEmail
        ? await accounts.pendingRegistration?.(flow.authEmail)
        : null);
    const retry =
      account?.status === "provisioning" || Boolean(!account && pending);
    const requestedHandle = hintedHandle(flow);
    const recoveryRequired = attempt?.state === "dispatched";
    const available = [];
    for (const handle of config.publicHandles ?? []) {
      if (!(await accounts.get(handle))) available.push(handle);
    }
    const locked = retry || Boolean(requestedHandle);
    const mode = locked
      ? "picker"
      : await effectiveHandleMode({ flow, config, defaultHandleMode });
    // In `random` mode the handle is assigned, never typed: it is generated
    // once, stored on the flow, and shown read-only. When no free handle turns
    // up, the form offers to try again instead of a field to type in.
    let assigned;
    let unassigned = false;
    // `noHandle` is for a page that just reported no free handle: it must not
    // look for one again, or it could show a handle under that message.
    if (mode === "random" && noHandle) unassigned = true;
    else if (mode === "random") {
      try {
        const full = await assignHandle({
          db,
          flows,
          accounts,
          config,
          flow,
          browser,
        });
        assigned = full.slice(0, full.indexOf("."));
      } catch (error) {
        if (!isHandleGenerationFailure(error)) throw error;
        unassigned = true;
      }
    }
    const initialHandle = retry
      ? pending.handle
      : (requestedHandle ?? assigned ?? prefilledHandle ?? available[0] ?? "");
    const reservedInvite = flow.authEmail
      ? (await db.get("entryway:invite-reservations", flow.authEmail))?.code
      : undefined;
    const invite =
      config.inviteCodeRequired ||
      config.invites ||
      (await db.list("entryway:invites")).length
        ? {
            required: Boolean(config.inviteCodeRequired),
            value: reservedInvite ?? "",
            readonly: Boolean(reservedInvite),
          }
        : null;
    const choices = retry
      ? [{ id: pending.pdsId, url: pending.pdsUrl }]
      : await accounts.placement.choices();
    const serversUnavailable = !retry && !choices.length;
    const { intro, button } = signupState(
      recoveryRequired,
      retry,
      assigned !== undefined,
      unassigned,
    );
    // An editable hosted handle takes only the name; the server appends this
    // domain (see withHandleDomain in signup-routes.mjs).
    const suffix =
      !locked && !config.publicHandles && config.handleDomains?.[0]
        ? `.${config.handleDomains[0].replace(/^\./, "")}`
        : "";
    const placeholder =
      config.publicHandles?.[0] ?? (suffix ? "alice" : "alice.entryway.test");
    const hint = assigned
      ? "This handle was assigned to you."
      : suffix
        ? `Enter a name and ${suffix} is added for you. A full handle containing a dot is used as typed.`
        : config.publicHandles
          ? `Available public test handles: ${available.join(", ") || "all current handles are reserved; sign in to an existing account"}.`
          : `Use a name ending in ${config.handleDomains?.[0] ?? ".entryway.test"}.`;
    // The live availability check needs the page's own script: nothing to
    // check when the handle is fixed, assigned or limited to public handles.
    const live =
      !locked &&
      !assigned &&
      !unassigned &&
      !config.publicHandles &&
      !recoveryRequired &&
      mode !== "random";
    const nonce = live ? randomBytes(16).toString("base64") : undefined;
    const form = renderSignup({
      ...base,
      intro,
      button,
      disabled: recoveryRequired,
      handleMode: mode,
      ...(live
        ? {
            checkHandleUrl: `/auth/check-handle?flow=${encodeURIComponent(flow.id)}`,
          }
        : {}),
      handle: {
        value: initialHandle,
        placeholder,
        readonly: locked || assigned !== undefined,
        unassigned,
        suffix,
        hint,
        suggestions: config.publicHandles ? available : null,
      },
      servers: choices.map((p) => ({
        id: p.id,
        url: p.url,
        selected: retry && p.id === pending.pdsId,
      })),
      serverLocked: retry,
      chooseServer: !retry && choices.length > 0,
      serversUnavailable,
      invite,
    }).body;
    return nonce
      ? {
          title: createTitle,
          body: form + handlePickerScript(nonce),
          policy: { scriptNonce: nonce, connectSelf: true },
        }
      : { title: createTitle, body: form };
  };
  return signupForm;
}

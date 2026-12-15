import { renderSignup } from "#entryway-ssr/account-registration";
import { registrationAccountForEmail } from "./create-account.js";
import {
  createPendingArrivalGuard,
  pendingArrivalMessage,
} from "../../accounts/pending-arrival.js";
const signupState = (recoveryRequired, retry) => {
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
  return {
    intro: "Your email is verified. Choose where your data will live.",
    button: "Create account",
  };
};

const departedReturnMessage =
  "This email belongs to an account that moved away from this service. You can bring that account back with an incoming migration; a new account cannot be created with this email.";

const createTitle = "Create your account";

export function createSignupForm({ db, config, accounts }) {
  /** The page title and body for a verified email: the signup form, or a
   * notice leading to /incoming. `error` is shown above a refused creation. */
  const signupForm = async (flow, browser, { error = "" } = {}) => {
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
    const requestedHint = flow.accountHint ?? flow.parameters?.login_hint;
    const hintedHandle =
      typeof requestedHint === "string" && !requestedHint.startsWith("did:")
        ? requestedHint.toLowerCase()
        : null;
    const recoveryRequired = attempt?.state === "dispatched";
    const available = [];
    for (const handle of config.publicHandles ?? []) {
      if (!(await accounts.get(handle))) available.push(handle);
    }
    const initialHandle = retry
      ? pending.handle
      : (hintedHandle ?? available[0] ?? "");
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
    const { intro, button } = signupState(recoveryRequired, retry);
    const locked = retry || Boolean(hintedHandle);
    // An editable hosted handle takes only the name; the server appends this
    // domain (see withHandleDomain in signup-routes.mjs).
    const suffix =
      !locked && !config.publicHandles && config.handleDomains?.[0]
        ? `.${config.handleDomains[0].replace(/^\./, "")}`
        : "";
    const placeholder =
      config.publicHandles?.[0] ?? (suffix ? "alice" : "alice.entryway.test");
    const hint = suffix
      ? `Enter a name and ${suffix} is added for you. A full handle containing a dot is used as typed.`
      : config.publicHandles
        ? `Available public test handles: ${available.join(", ") || "all current handles are reserved; sign in to an existing account"}.`
        : `Use a name ending in ${config.handleDomains?.[0] ?? ".entryway.test"}.`;
    const body = renderSignup({
      ...base,
      intro,
      button,
      disabled: recoveryRequired,
      handle: {
        value: initialHandle,
        placeholder,
        readonly: locked,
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
    return { title: createTitle, body };
  };
  return signupForm;
}

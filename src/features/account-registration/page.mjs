import { randomBytes } from "node:crypto";
import { renderSignup } from "#entryway-ssr/account-registration";
import { registrationAccountForEmail } from "./create-account.js";
import {
  assignHandle,
  effectiveHandleMode,
  hostedHandleDomain,
  hintedHandle,
  isHandleGenerationFailure,
} from "./handle-selection.mjs";
import { handlePickerScript } from "./handle-picker-script.mjs";
import { readHeldInviteCode, readInviteHost } from "./invites.mjs";
import {
  createPendingArrivalGuard,
  pendingArrivalMessage,
} from "../../accounts/pending-arrival.js";
// `assigned` and `unassigned` are `random` mode; `requested` is a signup for
// a handle or DID the client asked for, shown read-only.
const signupState = (
  recoveryRequired,
  retry,
  assigned,
  unassigned,
  requested,
) => {
  if (recoveryRequired)
    return {
      intro:
        "Your account setup is saved and waiting for operator recovery. Contact the service operator; retrying alone cannot resolve an uncertain server request. Your saved identity will be preserved.",
      button: "Waiting for operator recovery",
      busyLabel: "Waiting…",
    };
  if (retry)
    return {
      intro: "Your account setup is unfinished. Retry the saved handle.",
      button: "Retry account setup",
      busyLabel: "Retrying…",
    };
  if (unassigned)
    return {
      intro:
        "Your email is verified. We could not pick a handle for you just now. Try again.",
      button: "Try again",
      busyLabel: "Trying…",
    };
  if (assigned)
    return {
      intro: "Your email is verified. A handle was picked for you.",
      button: "Create account",
      busyLabel: "Creating…",
    };
  if (requested)
    return {
      intro: "Your email is verified. Choose your handle.",
      button: "Create account",
      busyLabel: "Creating…",
    };
  return {
    intro:
      "Your handle is your public username. People can use it to find you across apps on the AT Protocol network.",
    button: "Create",
    busyLabel: "Creating…",
  };
};

/** The hint under the handle field, in the order the cases are decided.
 * With a suffix, the explanation lives in "Learn more" instead. */
function handleHint({ assigned, suffix, config, available, hostedDomain }) {
  if (assigned) return "This handle was assigned to you.";
  if (config.publicHandles) {
    const choices =
      available.join(", ") ||
      "all current handles are reserved; sign in to an existing account";
    return `Available public test handles: ${choices}.`;
  }
  if (suffix) return "";
  return `Use a name ending in ${hostedDomain ? `.${hostedDomain}` : ".entryway.test"}.`;
}

const departedReturnMessage =
  "This email belongs to an account that moved away from this service. You can bring that account back with an incoming migration; a new account cannot be created with this email.";

const createTitle = "Create your account";
const chooseTitle = "Choose your handle";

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
        title: "Migration in progress",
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
      : await effectiveHandleMode({
          flow,
          config,
          accounts,
          defaultHandleMode,
        });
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
        assigned = full;
      } catch (error) {
        if (!isHandleGenerationFailure(error)) throw error;
        unassigned = true;
      }
    }
    const initialHandle = retry
      ? pending.handle
      : (requestedHandle ?? assigned ?? prefilledHandle ?? available[0] ?? "");
    // A saved setup is tied to its code. A failed one can leave a code behind.
    // Another code is then refused while the held one still admits onto every
    // PDS. One bound to a PDS can be replaced when the account goes elsewhere.
    let reservedInvite;
    let isInviteFixed = retry;
    if (retry)
      reservedInvite = (
        await db.get("entryway:invite-reservations", flow.authEmail)
      )?.code;
    else if (flow.authEmail) {
      reservedInvite = await readHeldInviteCode(db, flow.authEmail);
      isInviteFixed = (await readInviteHost(db, reservedInvite)) === null;
    }
    const invite =
      config.inviteCodeRequired ||
      config.invites ||
      (await db.has("entryway:invites"))
        ? {
            required: Boolean(config.inviteCodeRequired),
            value: reservedInvite ?? "",
            readonly: isInviteFixed && Boolean(reservedInvite),
          }
        : null;
    // Entryway places the account; an unfinished setup keeps its saved server.
    const serversUnavailable =
      !retry && !(await accounts.selectRegistrationPds());
    // The user chooses a handle only on a form they can type into; every
    // other state (a saved setup, an assigned, requested or missing handle,
    // a setup waiting for the operator) keeps the account page.
    const choosing =
      !recoveryRequired &&
      !retry &&
      !requestedHandle &&
      assigned === undefined &&
      !unassigned;
    const { intro, button, busyLabel } = signupState(
      recoveryRequired,
      retry,
      assigned !== undefined,
      unassigned,
      Boolean(requestedHandle),
    );
    // An editable hosted handle takes only the name; the server appends this
    // domain (see withHandleDomain in signup-routes.mjs).
    const hostedDomain = await hostedHandleDomain({ config, accounts });
    const suffix =
      !locked && assigned === undefined && hostedDomain
        ? `.${hostedDomain}`
        : "";
    const placeholder =
      config.publicHandles?.[0] ?? (suffix ? "alice" : "alice.entryway.test");
    const hint = handleHint({
      assigned,
      suffix,
      config,
      available,
      hostedDomain,
    });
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
      busyLabel,
      learnMore: [
        "A handle is the name other people see and type to find you. It becomes part of your account's address, like a website name, and you can change it later.",
        ...(suffix
          ? [
              `Enter a name and ${suffix} is added for you. A name containing a dot is used as your full handle, as typed.`,
            ]
          : []),
      ],
      disabled: recoveryRequired,
      handleMode: mode,
      ...(live
        ? {
            checkHandleUrl: `/auth/check-handle?flow=${encodeURIComponent(flow.id)}${suffix ? `&domain=${encodeURIComponent(hostedDomain)}` : ""}`,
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
      serversUnavailable,
      invite,
    }).body;
    return {
      title: choosing ? chooseTitle : createTitle,
      body: nonce ? form + handlePickerScript(nonce) : form,
      policy: {
        ...(nonce ? { scriptNonce: nonce, connectSelf: true } : {}),
        ...(choosing ? { screen: "handle" } : {}),
      },
    };
  };
  return signupForm;
}

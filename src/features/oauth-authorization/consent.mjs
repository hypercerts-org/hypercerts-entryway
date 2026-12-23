import { approvalVersion } from "../../database/oauth-approval.mjs";
import { InvalidRequestError } from "@atproto/oauth-provider/errors";
import { renderNotice } from "#entryway-ssr/ui";
import { renderConsent } from "#entryway-ssr/oauth-authorization";
import { matchesAuthorizationHint } from "../../accounts/rules.js";
import {
  completeAuthorization,
  GrantNoLongerApprovedError,
} from "./complete-authorization.mjs";
import { pendingArrivalMessage } from "../../accounts/pending-arrival.js";
import { isTakenDown, takenDownMessage } from "../../accounts/takedown.js";
import { describeClient, httpsUrl } from "./client-name.js";
import { describePermissions, hasDangerousPermissions } from "./permissions.js";

// The checkbox that acknowledges dangerous access (full identity control, every
// space on the network), as the reference's consent form words it. Its value
// is what /auth/consent requires for such a request.
export const ACKNOWLEDGE = {
  name: "acknowledge",
  value: "acknowledged",
  label: "I trust this app with sensitive access to my account",
  // Shown when a request that needed it arrived without it.
  error: "Confirm that you trust this app before you authorize it.",
};

/**
 * The consent page's markup for one request. `client` holds what the provider
 * resolved (`trusted`, `name`, `tosUri`, `policyUri`) and is treated as
 * untrusted when absent, so nothing it declared is shown. `context` holds the
 * permission sets and space declarations the rows need. The account's DID is
 * added here, since a space the account owns reads differently.
 */
export function renderConsentPage({
  flow,
  csrf,
  account,
  clientId,
  client,
  scope,
  context,
  backAction,
  error,
}) {
  const trust = {
    clientTrusted: client?.trusted === true,
    clientFirstParty: false,
  };
  const rowContext = { ...context, userDid: account.did };
  const { rows } = describePermissions(scope, rowContext, trust);
  const termsUrl = httpsUrl(client?.tosUri);
  const policyUrl = httpsUrl(client?.policyUri);
  return renderConsent({
    flow,
    csrf,
    did: account.did,
    handle: account.handle ? `@${account.handle}` : account.did,
    client: {
      id: clientId,
      // A self-declared name is shown only for a trusted client; any other is
      // "An application" (or "An application on your device" for a loopback
      // client). The page prints the client ID itself as the address.
      name: describeClient({
        clientId,
        name: client?.name,
        trusted: trust.clientTrusted,
      }),
      ...(termsUrl ? { termsUrl } : {}),
      ...(policyUrl ? { policyUrl } : {}),
    },
    scope,
    rows,
    ...(hasDangerousPermissions(scope ?? "", trust, rowContext)
      ? { acknowledge: ACKNOWLEDGE }
      : {}),
    ...(backAction ? { backAction } : {}),
    ...(error ? { error } : {}),
  });
}

export function createConsent({
  db,
  config,
  provider,
  stores,
  flows,
  accountAccess,
  pendingArrival,
  isTrustedClient,
  clientRequestsSignupConsentSkip,
}) {
  const { save, readCurrentIntent, pageForFlow } = flows;
  // The consent page for `account`: its markup and the page policy, which
  // every caller passes on. `error` is a refusal shown above the buttons.
  const consentForm = async (flow, browser, account, { error } = {}) => {
    const { body } = renderConsentPage({
      flow: flow.id,
      csrf: browser.csrf,
      account,
      clientId: flow.clientId,
      client: flow.client,
      scope: flow.parameters?.scope,
      context: flow.consentContext,
      // Back returns to the account choice. A PAR login_hint binds the
      // request to one account, so there is no choice to go back to.
      ...(flow.parameters?.login_hint ? {} : { backAction: "/auth/choose" }),
      ...(error ? { error } : {}),
    });
    // The consent card carries the deployment's short terms links.
    return {
      title: "Authorize",
      body,
      policy: { screen: "authorize", terms: true },
    };
  };
  // Whether approving `flow` for `did` needs the acknowledgment checkbox. The
  // consent route checks it server-side too, for a request that skips the
  // browser's own `required` validation.
  const requiresAcknowledgment = (flow, did) =>
    hasDangerousPermissions(
      flow.parameters?.scope ?? "",
      {
        clientTrusted: flow.client?.trusted === true,
        clientFirstParty: false,
      },
      { ...flow.consentContext, userDid: did },
    );
  const getFreshDeviceAccount = async (deviceId, did) => {
    const session = await provider.accountManager.getDeviceAccount(
      deviceId,
      did,
    );
    if (!session || provider.checkLoginRequired(session)) return null;
    const { handle, deactivated } = session.account;
    return { did: session.account.did, handle, deactivated };
  };
  // Loads what completeAuthorization needs, then lets the caller's policy decide
  // whether this sign-in may issue the code without showing consent. Every
  // lookup that precedes issuing the code is inside the try, so any failure
  // shows consent. getDeviceAccount throws for a missing device account, so
  // that case is covered too.
  const consentSkip = async (flow, browser, did, mayConsentBeSkipped) => {
    try {
      const version = await approvalVersion(db, did, flow.clientId);
      const client = await provider.clientManager.getClient(flow.clientId);
      const request = await flows.request(flow, browser);
      const deviceAccount = await provider.accountManager.getDeviceAccount(
        browser.deviceId,
        did,
      );
      if (!deviceAccount) return null;
      const skip = { client, request, deviceAccount, version };
      return (await mayConsentBeSkipped(skip)) ? skip : null;
    } catch {
      return null;
    }
  };
  // ePDS parity: a brand-new account skips consent only when the client is on
  // the Entryway trusted list and the client's metadata opts in with epds_skip_consent_on_signup. As in ePDS, a
  // prompt=consent request does not override that opt-in.
  const signupConsentSkip = async (flow, browser, did) => {
    const skip = await consentSkip(
      flow,
      browser,
      did,
      async ({ client }) =>
        client.isTrusted === true &&
        (await clientRequestsSignupConsentSkip(flow.clientId)) === true,
    );
    return (
      skip && {
        ...skip,
        // Re-check dynamic client trust inside completeAuthorization's
        // transaction so a concurrent Admin removal falls back to consent.
        stillApproved: async () =>
          !isTrustedClient || (await isTrustedClient(flow.clientId)) === true,
      }
    );
  };
  // The email hint's sign-on without a code skips consent when the stock
  // provider policy says this client already holds every requested scope. That policy also keeps
  // prompt=consent and new scopes on the consent page. An untrusted public
  // client never skips: the request manager already stores prompt=consent for
  // it, but Entryway does not rely on that rewrite staying in the provider.
  const priorGrantApproves = ({ client, request }, grant) =>
    (client.isConfidential || client.isTrusted) &&
    !provider.checkConsentRequired(request.parameters, grant);
  // The grant read here may be revoked before completeAuthorization commits, so
  // completion reruns the same policy on the grant it reads in its transaction.
  // Only a sign-in without an Entryway page uses this: a fresh remembered
  // account chosen in the chooser or named by an email hint. A code sign-in
  // always shows consent, as a stock PDS does after its sign-in page.
  const priorConsentSkip = async (flow, browser, did) => {
    const skip = await consentSkip(flow, browser, did, (found) =>
      priorGrantApproves(
        found,
        found.deviceAccount.authorizedClients.get(found.client.id),
      ),
    );
    return (
      skip && {
        ...skip,
        stillApproved: async (grant) => {
          if (
            !skip.client.isConfidential &&
            isTrustedClient &&
            (await isTrustedClient(flow.clientId)) !== true
          )
            return false;
          return priorGrantApproves(skip, grant);
        },
      }
    );
  };
  const authenticated = async (
    req,
    res,
    flow,
    browser,
    row,
    {
      identity,
      commitCookies = () => {},
      fromChooser = false,
      newAccount = false,
    } = {},
  ) => {
    const displayAccount =
      row.status === "active" && !isTakenDown(row) && flow.requestUri
        ? await stores.account(row.did)
        : null;
    const authorized = await db.transact(async () => {
      const current = await readCurrentIntent(flow, browser);
      if (
        fromChooser &&
        (current.authEmail !== identity.email.toLowerCase() ||
          current.authUserId !== identity.userId)
      )
        throw new InvalidRequestError("This account choice is no longer valid");
      const account = await accountAccess.requireBoundAccount(
        identity,
        row.did,
      );
      if (
        !matchesAuthorizationHint(
          account,
          current.accountHint,
          current.parameters?.login_hint,
        )
      )
        throw new InvalidRequestError(
          "Sign in to the account requested by this application",
        );
      current.authEmail = identity.email.toLowerCase();
      // Record the verified identity with the binding, so reopening the
      // authorization URL resumes at this consent form instead of asking for
      // another code.
      current.authUserId = identity.userId;
      // The latest choice wins. An unavailable account still replaces the
      // earlier selection, so that account's consent form no longer matches.
      current.authDid =
        account.status === "active" && !isTakenDown(account)
          ? account.did
          : undefined;
      // Inactive accounts still record this browser's fresh sign-in: the
      // account console requires it, and it is the only place to reactivate
      // or settle a migration. Authorization choosers skip deactivated
      // device accounts, so this does not make the account usable for OAuth.
      if (
        !["deleted", "departed"].includes(account.status) &&
        !isTakenDown(account)
      )
        await provider.accountManager.upsertDeviceAccount(
          browser.deviceId,
          account.did,
        );
      if (
        account.status === "active" &&
        !isTakenDown(account) &&
        !current.requestUri
      )
        await db.delete("auth-flows", current.id);
      else await save(current);
      return { current, account };
    });
    // Deleted or departed accounts cannot be restored, so verification must not
    // leave a browser session or point the user at reactivation.
    if (["deleted", "departed"].includes(authorized.account.status))
      return pageForFlow(
        res,
        "Account unavailable",
        authorized.account.status === "deleted"
          ? "<p>This account is deleted and cannot be used to sign in.</p>"
          : "<p>This account is no longer hosted here and cannot be used to sign in.</p>",
        authorized.current,
        403,
      );
    // A taken-down account gets no browser session, device or reactivation link.
    if (isTakenDown(authorized.account))
      return pageForFlow(
        res,
        "Account unavailable",
        `<p>${takenDownMessage}</p>`,
        authorized.current,
        403,
      );
    commitCookies();
    // Deny by default: a pending incoming arrival never authorizes an
    // application and is never offered reactivation.
    if (await pendingArrival.isPending(authorized.account))
      return pageForFlow(
        res,
        "Migration in progress",
        renderNotice({
          message: pendingArrivalMessage,
          action: {
            href: "/incoming",
            label: "Review your incoming migration",
          },
        }).body,
        authorized.current,
        409,
      );
    if (authorized.account.status !== "active")
      return pageForFlow(
        res,
        "Account unavailable",
        renderNotice({
          details: [
            "This account is deactivated. Open account settings to reactivate it.",
          ],
          action: {
            href: `/account?did=${encodeURIComponent(authorized.account.did)}`,
            label: "Open account settings",
          },
        }).body,
        authorized.current,
        403,
      );
    if (!authorized.current.requestUri)
      return res.redirect(
        303,
        `/account?did=${encodeURIComponent(authorized.account.did)}`,
      );
    const skip = newAccount
      ? await signupConsentSkip(
          authorized.current,
          browser,
          authorized.account.did,
        )
      : null;
    if (skip) {
      try {
        return await completeAuthorization({
          db,
          config,
          provider,
          refreshFlow: flows.refreshFlow,
          runRequest: flows.runRequest,
          res,
          flow: authorized.current,
          browser,
          ...skip,
        });
      } catch (error) {
        if (!(error instanceof GrantNoLongerApprovedError)) throw error;
      }
    }
    const consent = await consentForm(
      authorized.current,
      browser,
      displayAccount ?? authorized.account,
    );
    return pageForFlow(
      res,
      consent.title,
      consent.body,
      authorized.current,
      200,
      consent.policy,
    );
  };
  return {
    consentForm,
    authenticated,
    priorConsentSkip,
    getFreshDeviceAccount,
    requiresAcknowledgment,
  };
}

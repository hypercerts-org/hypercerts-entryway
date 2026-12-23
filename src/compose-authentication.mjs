import { createBetterAuthAuthentication } from "./authentication/better-auth.mjs";
import { createBrowserFlow } from "./http/browser-flow.mjs";
import { page, escapeHtml } from "./ui/html.mjs";
import { createLoginForms, maskEmail } from "./features/email-login/page.mjs";
import { mountEmailLogin } from "./features/email-login/routes.mjs";
import { createSignupForm } from "./features/account-registration/page.mjs";
import { createRandomHandleProvisioner } from "./features/account-registration/auto-provision.mjs";
import { mountSignupRoutes } from "./features/account-registration/signup-routes.mjs";
import { createConsent } from "./features/oauth-authorization/consent.mjs";
import { mountAuthorizationRoutes } from "./features/oauth-authorization/authorization-routes.mjs";
import { authorizationRedirect } from "./features/oauth-authorization/redirect.mjs";
import { signInClient } from "./features/oauth-authorization/client-name.js";
import { createPendingArrivalGuard } from "./accounts/pending-arrival.js";
import { readOtpPolicy } from "./accounts/otp-policy.js";
import { readLegalLinks } from "./accounts/legal-links.js";

export async function createAuthentication({
  app,
  db,
  config,
  accounts,
  accountAccess,
  provider,
  stores,
  mail,
  clientMetadataResolver,
  isTrustedClient,
  clientEmailRenderer,
  clientRequestsSignupConsentSkip,
  clientHandleMode,
  defaultHandleMode,
  runtimeSettingsStore,
}) {
  let accountSecurity;
  const getAccountSecurity = () => accountSecurity;
  const authentication = await createBetterAuthAuthentication({
    db,
    config,
    mail,
    runtimeSettingsStore,
  });
  const flows = createBrowserFlow({
    db,
    config,
    provider,
    stores,
    clientMetadataResolver,
    isTrustedClient,
    // Read per page, so an Admin change applies without a restart.
    readTerms: () => readLegalLinks(runtimeSettingsStore),
    redirectAuthorizationError: (res, error) =>
      authorizationRedirect(
        res,
        config.issuer,
        error.parameters,
        error.toJSON(),
      ),
  });
  const forms = createLoginForms(flows, {
    otpPolicy: () => readOtpPolicy(runtimeSettingsStore),
    // The sign-in subtitle names the application by its declared name when it
    // is trusted, otherwise by the host of its client ID.
    clientName: (flow) =>
      signInClient({
        clientId: flow.clientId,
        name: flow.client?.name,
        trusted: flow.client?.trusted === true,
      }),
  });
  const signupForm = createSignupForm({
    db,
    flows,
    config,
    accounts,
    defaultHandleMode,
  });
  const provisionRandomHandleAccount = createRandomHandleProvisioner({
    db,
    flows,
    config,
    accounts,
    defaultHandleMode,
  });
  const {
    consentForm,
    authenticated,
    priorConsentSkip,
    getFreshDeviceAccount,
    requiresAcknowledgment,
  } = createConsent({
    db,
    config,
    provider,
    stores,
    flows,
    accountAccess,
    pendingArrival: createPendingArrivalGuard(accounts.storage),
    isTrustedClient,
    clientRequestsSignupConsentSkip,
  });
  const { startEmailCode, resumeFlow } = mountEmailLogin({
    app,
    db,
    issuer: config.issuer,
    authentication,
    mail,
    flows,
    forms,
    signupForm,
    provisionRandomHandleAccount,
    authenticated,
    getFreshDeviceAccount,
    consentForm,
    getAccountSecurity,
    prepareOtpEmailBranding: clientEmailRenderer
      ? async ({ clientId, email }) => {
          const existing = await accounts.storage.listByEmail(email);
          const isNewUser = existing.every((row) => row.status === "deleted");
          return clientEmailRenderer.prepareOtpBranding({
            clientId,
            email,
            isNewUser,
          });
        }
      : undefined,
    async forgetBrowserAccounts(deviceId) {
      for (const entry of await provider.accountManager.listDeviceAccounts(
        deviceId,
      )) {
        await provider.accountManager.removeDeviceAccount(
          deviceId,
          entry.account.did,
        );
      }
    },
  });
  mountSignupRoutes({
    app,
    db,
    config,
    accounts,
    accountAccess,
    authentication,
    flows,
    signupForm,
    authenticated,
    defaultHandleMode,
  });
  mountAuthorizationRoutes({
    app,
    db,
    config,
    provider,
    runAuthorization: stores.runAuthorization,
    admitAuthorization: stores.admitAuthorization,
    flows,
    loginPage: forms.loginPage,
    consentForm,
    requiresAcknowledgment,
    startEmailCode,
    resumeFlow,
    getAccountByHint: (hint) => accounts.get(hint),
    listAccountsByEmail: (email) => accounts.storage.listByEmail(email),
    priorConsentSkip,
    maskEmail,
    clientHandleMode,
    defaultHandleMode,
  });
  return {
    ...authentication,
    loadBrowser: flows.loadBrowser,
    checkCsrf: flows.checkCsrf,
    page,
    escapeHtml,
    setAccountSecurity(service) {
      accountSecurity = service;
    },
  };
}

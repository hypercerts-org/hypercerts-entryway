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
import { createPendingArrivalGuard } from "./accounts/pending-arrival.js";
import { readOtpPolicy } from "./accounts/otp-policy.js";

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
    handleDomain: config.publicHandles ? undefined : config.handleDomains?.[0],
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

import {
  AccessTokenMode,
  JoseKey,
  OAuthProvider,
  safeFetchWrap,
} from "@atproto/oauth-provider/provider";
import { oauthMiddleware } from "@atproto/oauth-provider/middleware";
import { createOAuthStores } from "../../database/drizzle/oauth-stores.mjs";
import { createAuthentication } from "../../compose-authentication.mjs";
import { createClientMetadataResolver } from "../../oauth/client-metadata.js";
import { createClientEmailRenderer } from "../../mail/client-template.js";
import { trustedClientIds } from "./trusted-clients.mjs";

/** Serve registry-backed discovery from current associated resources on each request. */
export function mountAssociatedResourceMetadata(app, provider, accounts) {
  app.get(
    "/.well-known/oauth-authorization-server",
    async (_req, res, next) => {
      try {
        const resources = await accounts.associatedPds();
        res.set("Access-Control-Allow-Origin", "*");
        res.set("Cache-Control", "no-store");
        res.json({
          ...provider.metadata,
          protected_resources: [
            ...new Set(resources.map((resource) => resource.protectedResource)),
          ],
        });
      } catch (error) {
        next(error);
      }
    },
  );
}

export function createClientMetadataFetch({
  config,
  safeFetch,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5_000,
}) {
  // Only these exact managed client metadata documents may resolve privately.
  // All other URLs retain the provider's default SSRF protection.
  const localOrigin = new URL(config.clientUrl).origin;
  const localMetadata = new Set([
    `${localOrigin}/client-metadata.json`,
    `${localOrigin}/client-metadata-secondary.json`,
    `${localOrigin}/client-metadata-untrusted.json`,
    `${localOrigin}/client-metadata-public.json`,
  ]);
  const browserMetadata = config.browserClientMetadataUrl;
  if (browserMetadata) {
    const configured = new URL(browserMetadata);
    if (
      configured.protocol !== "https:" ||
      configured.username ||
      configured.password ||
      configured.search ||
      configured.hash ||
      configured.pathname !== "/oauth-client-metadata.json"
    ) {
      throw new Error("Invalid managed browser client metadata URL");
    }
  }
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const hostedClient =
      ["client.entryway.test", "client.entryway.example.com"].includes(
        url.hostname,
      ) && localMetadata.has(url.href);
    if (url.href === browserMetadata || hostedClient) {
      const originalSignal =
        init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const response = await fetchImpl(input, {
        ...init,
        redirect: "error",
        signal: originalSignal
          ? AbortSignal.any([originalSignal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error("Client metadata redirect refused");
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > 100_000) {
          throw new Error("Client metadata exceeds size limit");
        }
        chunks.push(chunk);
      }
      return new Response(Buffer.concat(chunks), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    return safeFetch(input, init);
  };
}

/**
 * Read the ePDS `epds_skip_consent_on_signup` extension from a client's raw
 * metadata document. The provider's parsed metadata drops unknown fields, so
 * this fetches the document again through the same restricted fetch. Any
 * failure answers false, which keeps the consent screen.
 */
export function createSignupConsentSkipReader(fetchMetadata) {
  const resolver = createClientMetadataResolver(fetchMetadata);
  return async (clientId) => {
    const metadata = await resolver.resolve(clientId);
    return metadata.epds_skip_consent_on_signup === true;
  };
}

export async function createOAuth({
  app,
  db,
  config,
  accounts,
  accountAccess,
  mail,
  runtimeSettingsStore,
}) {
  const stores = createOAuthStores(db, accounts);
  const clientFetch = createClientMetadataFetch({
    config,
    safeFetch: safeFetchWrap(),
  });
  const clientMetadataResolver = createClientMetadataResolver(clientFetch);
  const isTrustedClient = async (clientId) => {
    if (typeof clientId !== "string" || !clientId) return false;
    if (trustedClientIds(config).includes(clientId)) return true;
    return runtimeSettingsStore
      ? await runtimeSettingsStore.isTrustedClient(clientId)
      : false;
  };
  const clientEmailRenderer = createClientEmailRenderer({
    fetchTemplateImpl: clientFetch,
    isTrustedClient,
    resolveClientMetadata: (clientId, opts) =>
      clientMetadataResolver.resolve(clientId, opts),
    getAllowedDomains: async () =>
      (await runtimeSettingsStore?.getSetting("emailTemplateAllowedDomains")) ??
      [],
  });
  const provider = new OAuthProvider({
    issuer: config.issuer,
    keyset: [await JoseKey.fromJWK(config.jwtJwk)],
    dpopSecret: config.dpopSecret,
    accessTokenMode: AccessTokenMode.stateless,
    tokenMaxAge: config.accessTokenMaxAge ?? 5 * 60_000,
    store: stores,
    cookie: {
      secure: new URL(config.issuer).protocol === "https:",
      sameSite: "lax",
    },
    metadata: { protected_resources: [] },
    inviteCodeRequired: Boolean(config.inviteCodeRequired),
    availableUserDomains: config.handleDomains,
    safeFetch: clientFetch,
    async getClientInfo(clientId) {
      return { isTrusted: await isTrustedClient(clientId) };
    },
    async onAuthorized({ account, client }) {
      await db.set("events", `${Date.now()}-${crypto.randomUUID()}`, {
        type: "oauth.authorized",
        did: account.did,
        clientId: client.id,
        at: new Date(),
      });
    },
  });
  const authentication = await createAuthentication({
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
    runtimeSettingsStore,
    clientRequestsSignupConsentSkip: async (clientId) =>
      (await clientMetadataResolver.resolve(clientId))
        .epds_skip_consent_on_signup === true,
    clientHandleMode: async (clientId) =>
      (await clientMetadataResolver.resolve(clientId)).epds_handle_mode,
    defaultHandleMode: () =>
      runtimeSettingsStore?.getSetting("defaultHandleMode"),
  });
  // Mount the supported provider middleware after our authorization page and
  // before any global Express body parser. No provider routers are mutated.
  mountAssociatedResourceMetadata(app, provider, accounts);
  const protocol = oauthMiddleware(provider, {
    onError(_req, _res, error, message) {
      console.error(message, error.message);
    },
  });
  const protocolPaths = new Set([
    "/.well-known/oauth-authorization-server",
    "/oauth/jwks",
    "/oauth/par",
    "/oauth/token",
    "/oauth/revoke",
  ]);
  app.use((req, res, next) =>
    protocolPaths.has(req.path)
      ? stores.runExchange(() => protocol(req, res, next))
      : next(),
  );
  return {
    provider,
    stores,
    clientMetadataResolver,
    isTrustedClient,
    clientEmailRenderer,
    clientFetch,
    ...authentication,
  };
}

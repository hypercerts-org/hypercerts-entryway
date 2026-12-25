import { createHash } from "node:crypto";
import { ipKeyGenerator, MemoryStore, rateLimit } from "express-rate-limit";
import {
  AccessTokenMode,
  JoseKey,
  OAuthProvider,
  safeFetchWrap,
} from "@atproto/oauth-provider/provider";
import { oauthMiddleware } from "@atproto/oauth-provider/middleware";
import { SpacePermission } from "@atproto/oauth-scopes";
import { createOAuthStores } from "../../database/drizzle/oauth-stores.mjs";
import { createAuthentication } from "../../compose-authentication.mjs";
import { createClientMetadataResolver } from "../../oauth/client-metadata.js";
import { createClientEmailRenderer } from "../../mail/client-template.js";
import { requestFailureEvent } from "../../logging/request-event.js";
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
  const privateNetworkMetadata = config.privateNetworkClientMetadataUrl;
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const hostedClient =
      ["client.entryway.test", "client.entryway.example.com"].includes(
        url.hostname,
      ) && localMetadata.has(url.href);
    if (url.href === privateNetworkMetadata || hostedClient) {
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

const PUSHED_REQUEST_POLICY = "pushed-authorization-request";

/**
 * The provider's stock limits on pushed authorization requests: 3000 per
 * authenticated client and 50 per public client and address, per 5 minutes.
 * Counted in this process, so a flood never waits on the authority lock. The
 * provider names each rule `oauth-<policy>-...`; every other policy (sign-in
 * pages, authorization pages) stays unlimited, as it is without this option.
 * A client ID has no maximum length, so counters are keyed by its digest.
 */
/**
 * Normalizes the trailing IP on space-delimited provider keys (such as
 * `publicClientIpKey`, `"<client_id> <ip>"`) so IPv6 addresses share one /56
 * budget, matching the per-address middleware.
 */
function normalizeRateLimitKey(key) {
  const space = key.lastIndexOf(" ");
  if (space === -1) return key;
  const address = key.slice(space + 1);
  return `${key.slice(0, space)} ${ipKeyGenerator(address)}`;
}

export function createOAuthRateLimits() {
  return {
    factory({ name, points, durationMs }) {
      if (!name.startsWith(`oauth-${PUSHED_REQUEST_POLICY}-`))
        return {
          consume: async () => ({ remainingPoints: points, msBeforeNext: 0 }),
        };
      const hits = new MemoryStore();
      hits.init({ windowMs: durationMs });
      return {
        async consume(key) {
          const { totalHits, resetTime } = await hits.increment(
            createHash("sha256")
              .update(normalizeRateLimitKey(key))
              .digest("base64url"),
          );
          return {
            remainingPoints: points - totalHits,
            msBeforeNext: Math.max(0, resetTime.getTime() - Date.now()),
          };
        },
      };
    },
  };
}

/**
 * At most `limit` pushed authorization requests per address and 5 minutes, over
 * all clients. A public client can name itself anything, so the provider's own
 * rules do not bound one caller. This runs before the provider reads the body
 * or fetches metadata, so a refused request costs one counter per address
 * (IPv6 addresses count by their /56) and adds nothing per client. The refusal
 * is the provider's own `rate_limit_exceeded` answer.
 */
export function createPushedRequestAddressLimit({ limit = 3000 } = {}) {
  const limiter = rateLimit({
    windowMs: 5 * 60_000,
    limit,
    standardHeaders: false,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
    handler(req, res) {
      const wait = Math.max(
        1,
        Math.ceil((req.rateLimit.resetTime.getTime() - Date.now()) / 1000),
      );
      res
        .status(429)
        .set({
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Expose-Headers": "Retry-After",
          "Cache-Control": "no-store",
          Pragma: "no-cache",
          "Retry-After": String(wait),
        })
        .json({
          error: "rate_limit_exceeded",
          error_description: "Too many requests, please try again later",
        });
    },
  });
  return (req, res, next) =>
    req.method === "POST" && req.path === "/oauth/par"
      ? limiter(req, res, next)
      : next();
}

function grantsSpaceAccess(scope) {
  return (
    typeof scope === "string" &&
    scope.split(" ").some((token) => SpacePermission.fromString(token) !== null)
  );
}

export async function createOAuth({
  app,
  db,
  config,
  accounts,
  accountAccess,
  mail,
  runtimeSettingsStore,
  onSpaceTokenIssued,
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
    rateLimits: createOAuthRateLimits(),
    cookie: {
      secure: new URL(config.issuer).protocol === "https:",
      sameSite: "lax",
    },
    metadata: { protected_resources: [] },
    inviteCodeRequired: Boolean(config.inviteCodeRequired),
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
    async onTokenCreated({ account, scope }) {
      if (!onSpaceTokenIssued) return;
      try {
        if (!grantsSpaceAccess(scope)) return;
        await onSpaceTokenIssued(account.did);
      } catch (error) {
        const code =
          error &&
          typeof error === "object" &&
          "code" in error &&
          typeof error.code === "string"
            ? error.code
            : "SpacesMigrationBumpFailed";
        console.error(
          JSON.stringify({
            event: "spaces-migration.bump-failed",
            code,
          }),
        );
      }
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
    onError(_req, res, error) {
      const status = Number(error?.status ?? error?.statusCode ?? 500);
      const operationId =
        typeof res?.locals?.operationId === "string"
          ? res.locals.operationId
          : "";
      console.error(
        JSON.stringify(requestFailureEvent(status, error, operationId)),
      );
    },
  });
  const protocolPaths = new Set([
    "/.well-known/oauth-authorization-server",
    "/oauth/jwks",
    "/oauth/par",
    "/oauth/token",
    "/oauth/revoke",
  ]);
  app.use(createPushedRequestAddressLimit());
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

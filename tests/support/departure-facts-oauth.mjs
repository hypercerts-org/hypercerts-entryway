// The driver's OAuth client (decision D-1 condition 4, and the first row of the
// differences table). The sandbox's synthetic client declares a fixed scope and
// the provider refuses an undeclared one, so the driver declares exactly the
// scope it asks for as an atproto loopback client: public, DPoP-bound, redirect
// `http://127.0.0.1/`. A browser answers Entryway's sign-in and consent screens;
// the code exchange, PAR, PKCE and the first DPoP proofs are the OAuth client
// library's. The result is a grant (client id, issuer, DPoP key, refresh token)
// that the sidecar keeps and the restored legs refresh from.
//
// The browser step cannot run without a sandbox; its pure parts (client
// metadata, grant extraction, in-memory stores) are tested.
import {
  NodeOAuthClient,
  atprotoLoopbackClientMetadata,
  buildAtprotoLoopbackClientId,
} from "@atproto/oauth-client-node";

export class GrantNotHarvestedError extends Error {
  constructor() {
    // Fixed: the stored session holds a refresh token and a private key.
    super("OAuth grant could not be harvested");
    this.name = "GrantNotHarvestedError";
  }
}

const REDIRECT_URI = "http://127.0.0.1/";

/** The loopback client for one scope set: its id, metadata and redirect URI. */
export function loopbackClientFor(scope) {
  const clientId = buildAtprotoLoopbackClientId({
    scope,
    redirect_uris: [REDIRECT_URI],
  });
  return {
    clientId,
    clientMetadata: atprotoLoopbackClientMetadata(clientId),
    redirectUri: REDIRECT_URI,
  };
}

/** In-memory state and session stores; nothing leaves the process. */
export function createGrantStores() {
  const state = new Map();
  const sessions = new Map();
  const store = (map) => ({
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
    async del(key) {
      map.delete(key);
    },
  });
  return {
    stateStore: store(state),
    sessionStore: { ...store(sessions), subjects: () => [...sessions.keys()] },
  };
}

/** The five fields a restored leg needs from a stored session. */
export function grantFromStoredSession(stored, { clientId }) {
  const tokenSet = stored?.tokenSet;
  if (
    !tokenSet ||
    typeof tokenSet.refresh_token !== "string" ||
    typeof tokenSet.iss !== "string" ||
    typeof stored.dpopJwk?.d !== "string"
  )
    throw new GrantNotHarvestedError();
  return {
    clientId,
    issuer: tokenSet.iss,
    dpopJwk: stored.dpopJwk,
    refreshToken: tokenSet.refresh_token,
    scope: typeof tokenSet.scope === "string" ? tokenSet.scope : "",
  };
}

const noHandles = {
  async resolve() {
    return null;
  },
};

/**
 * Collects one grant through the browser. `page` signs in as `identity` (the
 * email code comes from `readSignInCode`) and allows access; the redirect to the
 * loopback address is intercepted, never followed.
 */
export async function authorizeGrant({
  page,
  identity,
  scope,
  issuer,
  plcUrl,
  fetchImpl = globalThis.fetch,
  readSignInCode,
  callbackTimeoutMs = 60_000,
}) {
  const { clientId, clientMetadata, redirectUri } = loopbackClientFor(scope);
  const { stateStore, sessionStore } = createGrantStores();
  const client = new NodeOAuthClient({
    clientMetadata,
    stateStore,
    sessionStore,
    handleResolver: noHandles,
    plcDirectoryUrl: plcUrl,
    fetch: fetchImpl,
    allowHttp: false,
  });
  let timer;
  let onRequest;
  const callback = new Promise((resolve, reject) => {
    timer = setTimeout(
      () => reject(new GrantNotHarvestedError()),
      callbackTimeoutMs,
    );
    page.route(`${redirectUri}**`, async (route) => {
      clearTimeout(timer);
      resolve(new URL(route.request().url()));
      await route.abort();
    });
    // Consent answers with a 303 to the redirect URI, and routes never see a
    // redirect hop, so read it from the request event. Nothing listens on the
    // loopback port, so the navigation fails without reaching any service.
    onRequest = (request) => {
      if (!request.url().startsWith(redirectUri)) return;
      clearTimeout(timer);
      resolve(new URL(request.url()));
    };
    page.on?.("request", onRequest);
  });
  // The sign-in step is awaited before the callback is, and the timer can fire
  // in between: observe the rejection from the start so it is never unhandled.
  callback.catch(() => {});
  try {
    const url = await client.authorize(issuer, {
      scope,
      redirect_uri: redirectUri,
    });
    await page.goto(url.href);
    await readSignInCode(page, identity);
    const redirected = await callback;
    const { session } = await client.callback(redirected.searchParams);
    return grantFromStoredSession(await sessionStore.get(session.sub), {
      clientId,
    });
  } finally {
    clearTimeout(timer);
    page.off?.("request", onRequest);
  }
}

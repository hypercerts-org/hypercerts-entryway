import { createHash, randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { HandleResolver } from "@atproto/identity";
import {
  AtprotoHandleResolverNode,
  NodeOAuthClient,
  requestLocalLock,
  type NodeSavedSession,
  type NodeSavedState,
} from "@atproto/oauth-client-node";
import { isValidDid, isValidHandle } from "@atproto/syntax";
import type {
  AdminScope,
  AdminSession,
  AdminStore,
} from "../../database/admin-store.port.js";
import { canonicalBasic } from "../../http/authorization-scheme.js";
import { HttpError } from "../../http/http-error.mjs";
import { equalSecret } from "../../secret-equality.js";
import type { AdminAuthFailureGuard } from "../../http/instance-status.js";

export const ADMIN_SESSION_COOKIE = "entryway_admin_session";
export const ADMIN_LOGIN_CSRF_COOKIE = "entryway_admin_login_csrf";
export const ADMIN_FLOW_COOKIE = "entryway_admin_flow";

export type AdminPrincipal = {
  kind: "admin-session" | "admin-password";
  /** Null for the shared administrator password, which names no person. */
  did: string | null;
  handle: string | null;
  session: AdminSession | null;
} & AdminScope;

export interface AdminRouteOptions {
  /** Who may use the route. Only fleet administrators when left out, so a new
   * route is closed to PDS operators until it is opened here. */
  roles?: readonly AdminScope["role"][];
}

/** For a route whose handler limits its answer to the caller's hosts, and whose
 * change checks them again in the transaction that makes it. */
export const OPEN_TO_OPERATORS: AdminRouteOptions = {
  roles: ["fleet-admin", "pds-operator"],
};

export const admits = (
  { roles = ["fleet-admin"] }: AdminRouteOptions,
  { role }: AdminScope,
): boolean => roles.includes(role);

export function assertRole(
  options: AdminRouteOptions,
  scope: AdminScope,
  message: string,
): void {
  if (!admits(options, scope)) throw new HttpError(403, "Forbidden", message);
}

export const NO_ROLE_MESSAGE =
  "This account no longer has administrator access";

/** Who signed in, as the OAuth client verified it. */
export interface AdminOAuthSession {
  did: string;
  /** The authorization server that issued the token. */
  issuer: string;
  /** The PDS that the DID document names. */
  pdsUrl: string;
  /** Revokes the tokens of this sign-in at their issuer. */
  signOut: () => Promise<void>;
}

export interface AdminOAuthResult {
  session: AdminOAuthSession;
  state: string | null;
}

export interface AdminOAuthAdapter {
  clientMetadata: Record<string, unknown>;
  authorize(
    input: string,
    options?: { scope?: string; state?: string },
  ): Promise<URL>;
  callback(params: URLSearchParams): Promise<AdminOAuthResult>;
}

export interface AdminHandleLookup {
  resolve(handle: string): Promise<string | undefined>;
}

export interface AdminAuthConfig {
  issuer: string;
  plcUrl?: string;
  adminPassword: string;
  adminSeedDid?: string;
}

function opaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

function digestFlowId(flowId: string): string {
  return createHash("sha256").update(flowId).digest("base64url");
}

function parseCallbackState(rawState: string | null): {
  digest: string;
  handle: string | null;
} {
  if (!rawState) return { digest: "", handle: null };
  try {
    const parsed = JSON.parse(rawState) as { d?: unknown; h?: unknown };
    const digest = typeof parsed.d === "string" ? parsed.d : "";
    const handle =
      typeof parsed.h === "string" && isValidHandle(parsed.h) ? parsed.h : null;
    return { digest, handle };
  } catch {
    return { digest: "", handle: null };
  }
}

const signInElsewhere = () =>
  new HttpError(
    403,
    "AdminSignInElsewhere",
    "This account belongs to a PDS of this Entryway, so only Entryway can sign it in here. Another sign-in server was named for it, so you were not signed in.",
  );

/** Revokes the tokens of a sign-in that is over, at a server that may sign the
 * DID in. Not awaited, because that server can be slow or fail; the tokens then
 * expire there. */
function revokeTokens(session: AdminOAuthSession): void {
  session.signOut().catch(() => undefined);
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out.set(key, decodeURIComponent(rawValue));
    } catch {
      out.set(key, rawValue);
    }
  }
  return out;
}

export function normalizeHandleInput(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

function setHttpCookie(
  res: Response,
  name: string,
  value: string,
  config: AdminAuthConfig,
  maxAgeSeconds?: number,
): void {
  const secure = new URL(config.issuer).protocol === "https:";
  if (maxAgeSeconds === 0) {
    res.clearCookie(name, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure,
    });
    return;
  }
  res.cookie(name, value, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure,
    ...(maxAgeSeconds !== undefined ? { maxAge: maxAgeSeconds * 1000 } : {}),
  });
}

/** Sends the requests of one callback, but no revocation before `release`. The
 * OAuth client revokes the tokens itself when it rejects the server that issued
 * them, and that server may be one that is refused. A callback posts only to get
 * the tokens, so a post after that revokes them. */
function holdRevocation(send: typeof fetch) {
  let issued = false;
  let released = false;
  const heldFetch: typeof fetch = async (input, init) => {
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method !== "POST" || released) return send(input, init);
    if (issued) throw new Error("RevocationHeld");
    const response = await send(input, init);
    issued = response.ok;
    return response;
  };
  return {
    fetch: heldFetch,
    release() {
      released = true;
    },
  };
}

export function createAdminOAuthAdapter(options: {
  config: AdminAuthConfig;
  adminStore: AdminStore;
  fetchImpl?: typeof fetch;
  handleResolver?: AdminHandleLookup;
}): AdminOAuthAdapter {
  const { config, adminStore, fetchImpl, handleResolver } = options;
  const issuerOrigin = new URL(config.issuer).origin;
  const isHttp = new URL(config.issuer).protocol === "http:";
  const clientMetadata = {
    client_id: `${issuerOrigin}/admin/oauth/client-metadata.json`,
    client_name: "Entryway Admin",
    client_uri: `${issuerOrigin}/admin`,
    redirect_uris: [`${issuerOrigin}/admin/oauth/callback`] as [string],
    scope: "atproto",
    grant_types: ["authorization_code", "refresh_token"] as [
      "authorization_code",
      "refresh_token",
    ],
    response_types: ["code"] as ["code"],
    application_type: "web" as const,
    token_endpoint_auth_method: "none" as const,
    dpop_bound_access_tokens: true,
  };
  // One for all clients, because each has its own connections.
  const clientHandleResolver = handleResolver
    ? {
        resolve: async (handle: string) => {
          const resolved = await handleResolver.resolve(handle);
          if (
            resolved &&
            (resolved.startsWith("did:plc:") || resolved.startsWith("did:web:"))
          ) {
            return resolved as `did:plc:${string}` | `did:web:${string}`;
          }
          return null;
        },
      }
    : new AtprotoHandleResolverNode(fetchImpl ? { fetch: fetchImpl } : {});
  const send = fetchImpl ?? globalThis.fetch;
  // Each client has its own tokens, in memory: the console uses them for nothing
  // after the callback, and no other sign-in may find them.
  const createClient = (clientFetch: typeof fetch) => {
    const tokens = new Map<string, NodeSavedSession>();
    return new NodeOAuthClient({
      clientMetadata,
      stateStore: adminStore.oauthStateStore<NodeSavedState>(),
      sessionStore: {
        get: (did) => tokens.get(did),
        set: (did, value) => void tokens.set(did, value),
        del: (did) => void tokens.delete(did),
      },
      requestLock: (name, fn) => requestLocalLock(`admin-oauth:${name}`, fn),
      ...(config.plcUrl ? { plcDirectoryUrl: config.plcUrl } : {}),
      allowHttp: isHttp,
      fetch: clientFetch,
      handleResolver: clientHandleResolver,
    });
  };
  const client = createClient(send);
  return {
    clientMetadata,
    authorize: (input, opts) => client.authorize(input, opts),
    async callback(params) {
      const requests = holdRevocation(send);
      const { session, state } = await createClient(requests.fetch).callback(
        params,
      );
      // `aud` is the PDS that the client verified for this sign-in.
      const { aud } = await session.getTokenInfo(false);
      return {
        session: {
          did: session.did,
          // From the metadata that the client read at the issuer itself, and
          // used to get the token.
          issuer: session.serverMetadata.issuer,
          pdsUrl: aud,
          signOut() {
            requests.release();
            return session.signOut();
          },
        },
        state,
      };
    },
  };
}

export function createAdminAuth(options: {
  config: AdminAuthConfig;
  adminStore: AdminStore;
  oauthAdapter?: AdminOAuthAdapter;
  handleResolver?: AdminHandleLookup;
  fetchImpl?: typeof fetch;
  basicAuthGuard?: AdminAuthFailureGuard;
}) {
  const { config, adminStore, fetchImpl, basicAuthGuard } = options;
  const issuerOrigin = new URL(config.issuer).origin;
  const defaultResolver = new HandleResolver();
  const handleLookup: AdminHandleLookup = options.handleResolver ?? {
    resolve: (handle: string) => defaultResolver.resolve(handle),
  };
  const oauth =
    options.oauthAdapter ??
    createAdminOAuthAdapter({
      config,
      adminStore,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(options.handleResolver
        ? { handleResolver: options.handleResolver }
        : {}),
    });

  const expectedBasic = () => {
    const encoded = Buffer.from(`admin:${config.adminPassword}`).toString(
      "base64",
    );
    return `Basic ${encoded}`;
  };

  return {
    clientMetadata(): Record<string, unknown> {
      return oauth.clientMetadata;
    },

    async resolveHandle(
      raw: unknown,
    ): Promise<{ handle: string; did: string }> {
      const handle = normalizeHandleInput(raw);
      if (!handle || !isValidHandle(handle))
        throw new HttpError(
          400,
          "InvalidHandle",
          "Enter a valid AT Protocol handle (for example, alice.bsky.social)",
        );
      let did: string | undefined;
      try {
        did = await handleLookup.resolve(handle);
      } catch {
        throw new HttpError(
          502,
          "HandleResolutionFailed",
          "Could not resolve that AT Protocol handle",
        );
      }
      if (!did || !isValidDid(did))
        throw new HttpError(
          404,
          "HandleNotFound",
          "No AT Protocol account was found for that handle",
        );
      return { handle, did };
    },

    async beginLogin(
      rawIdentifier: unknown,
      res: Response,
    ): Promise<{ redirectUrl: URL }> {
      const normalized = normalizeHandleInput(rawIdentifier);
      if (
        !normalized ||
        (!isValidHandle(normalized) && !isValidDid(normalized))
      )
        throw new HttpError(
          400,
          "InvalidIdentifier",
          "Enter a valid AT Protocol handle or DID",
        );
      const flowId = opaqueToken();
      const statePayload = JSON.stringify({
        d: digestFlowId(flowId),
        h: isValidHandle(normalized) ? normalized : null,
      });
      let redirectUrl: URL;
      try {
        redirectUrl = await oauth.authorize(normalized, {
          scope: "atproto",
          state: statePayload,
        });
      } catch {
        throw new HttpError(
          502,
          "OAuthAuthorizeFailed",
          "Could not find or reach the account's sign-in service. Check the handle or DID, and that its PDS is reachable.",
        );
      }
      // Keeps the person from typing a code into the page of another server.
      // The callback decides who is signed in, so a handle that does not
      // resolve here is no reason to stop.
      if (redirectUrl.origin !== issuerOrigin) {
        const did = isValidDid(normalized)
          ? normalized
          : await handleLookup.resolve(normalized).catch(() => undefined);
        if (did && (await adminStore.holdsAccount(did)))
          throw signInElsewhere();
      }
      setHttpCookie(res, ADMIN_FLOW_COOKIE, flowId, config, 15 * 60);
      return { redirectUrl };
    },

    async completeCallback(
      req: Request,
      res: Response,
    ): Promise<
      | { authorized: true; session: AdminSession }
      | { authorized: false; did: string; handle: string | null }
    > {
      const cookies = parseCookies(req.headers.cookie);
      const expectedFlowId = cookies.get(ADMIN_FLOW_COOKIE) ?? "";
      setHttpCookie(res, ADMIN_FLOW_COOKIE, "", config, 0);
      const queryIndex = req.originalUrl.indexOf("?");
      const params = new URLSearchParams(
        queryIndex >= 0 ? req.originalUrl.slice(queryIndex + 1) : "",
      );
      if (!params.get("code") || !params.get("state"))
        throw new HttpError(
          400,
          "InvalidOAuthCallback",
          "Sign-in was cancelled or incomplete",
        );
      let result: AdminOAuthResult;
      try {
        result = await oauth.callback(params);
      } catch {
        throw new HttpError(
          400,
          "OAuthCallbackFailed",
          "Could not verify the AT Protocol sign-in callback",
        );
      }
      const { digest: parsedDigest, handle: claimedHandle } =
        parseCallbackState(result.state);
      if (
        !expectedFlowId ||
        !parsedDigest ||
        !equalSecret(digestFlowId(expectedFlowId), parsedDigest)
      )
        throw new HttpError(
          400,
          "InvalidOAuthState",
          "Sign-in state expired or did not match this browser. Try signing in again.",
        );
      const { did, issuer, pdsUrl } = result.session;
      let session: AdminSession;
      try {
        session = await adminStore.createSession({
          did,
          handle: claimedHandle,
          byEntryway: issuer === issuerOrigin,
          pdsUrl,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        if (reason === "AdminNotAuthorized") {
          revokeTokens(result.session);
          return { authorized: false, did, handle: claimedHandle };
        }
        // No request to the server, which is refused or, after any other error,
        // may be. The tokens expire there.
        if (reason === "AdminSignInElsewhere") throw signInElsewhere();
        throw error;
      }
      revokeTokens(result.session);
      setHttpCookie(
        res,
        ADMIN_SESSION_COOKIE,
        session.id,
        config,
        12 * 60 * 60,
      );
      return { authorized: true, session };
    },

    /** Answers `no-role` once for a session whose DID lost its last role. */
    async readBrowserSession(
      req: Request,
    ): Promise<AdminSession | "no-role" | null> {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies.get(ADMIN_SESSION_COOKIE);
      if (!token) return null;
      return adminStore.readSession(token);
    },

    async logout(req: Request, res: Response): Promise<void> {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies.get(ADMIN_SESSION_COOKIE);
      if (token) await adminStore.deleteSession(token);
      setHttpCookie(res, ADMIN_SESSION_COOKIE, "", config, 0);
    },

    ensureLoginCsrf(req: Request, res: Response): string {
      const cookies = parseCookies(req.headers.cookie);
      const existing = cookies.get(ADMIN_LOGIN_CSRF_COOKIE);
      if (existing && /^[A-Za-z0-9_-]{32,128}$/.test(existing)) return existing;
      const fresh = opaqueToken();
      setHttpCookie(res, ADMIN_LOGIN_CSRF_COOKIE, fresh, config, 60 * 60);
      return fresh;
    },

    assertLoginCsrf(req: Request, supplied: unknown): void {
      const cookies = parseCookies(req.headers.cookie);
      const expected = cookies.get(ADMIN_LOGIN_CSRF_COOKIE) ?? "";
      if (
        typeof supplied !== "string" ||
        !expected ||
        !equalSecret(expected, supplied)
      )
        throw new HttpError(
          403,
          "InvalidCsrf",
          "Refresh the sign-in page and try again",
        );
    },

    assertSessionCsrf(session: AdminSession, supplied: unknown): void {
      if (typeof supplied !== "string" || !equalSecret(session.csrf, supplied))
        throw new HttpError(
          403,
          "InvalidCsrf",
          "Invalid or expired session token. Reload the page and retry.",
        );
    },

    /** Checks the token that a browser session must send with a change. The
     * shared password needs none. */
    assertXrpcCsrf(req: Request, { session }: AdminPrincipal): void {
      if (!session) return;
      const headerToken = req.get("x-admin-csrf");
      const bodyToken =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)._csrf
          : undefined;
      this.assertSessionCsrf(session, headerToken ?? bodyToken);
    },

    async authenticateXrpc(req: Request): Promise<AdminPrincipal> {
      const session = await this.readBrowserSession(req);
      if (session === "no-role")
        throw new HttpError(403, "Forbidden", NO_ROLE_MESSAGE);
      if (session) {
        return {
          kind: "admin-session",
          did: session.did,
          handle: session.handle,
          session,
          ...session.scope,
        };
      }
      const suppliedBasic = canonicalBasic(req.headers.authorization);
      if (suppliedBasic) {
        if (basicAuthGuard) await basicAuthGuard.assertAllowed(req);
        if (equalSecret(suppliedBasic, expectedBasic())) {
          return {
            kind: "admin-password",
            did: null,
            handle: null,
            session: null,
            role: "fleet-admin",
            allowedHostIds: "all",
          };
        }
        if (basicAuthGuard) await basicAuthGuard.recordFailure(req);
      }
      throw new HttpError(
        401,
        "AuthRequired",
        "Administrator authentication required",
      );
    },
  };
}

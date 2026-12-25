import { decodeJwt, decodeProtectedHeader } from "jose";
import { verifyJwt } from "@atproto/xrpc-server";
import { getPdsEndpoint, getVerificationMaterial } from "@atproto/common";
import { getDidKeyFromMultibase } from "@atproto/identity";
import { ScopePermissionsTransition } from "@atproto/oauth-scopes";
import { InvalidTokenError, OAuthError } from "@atproto/oauth-provider/errors";
import { HttpError } from "./http-error.mjs";
import { matchesManagedPlcEndpoint } from "../plc/departure-key-policy.js";
import { isDirectoryOutage } from "../plc/observations.js";
import { canonicalBasic, schemeCredential } from "./authorization-scheme.js";
import { equalSecret } from "../secret-equality.js";
import { ipKeyGenerator, MemoryStore } from "express-rate-limit";
import {
  SHARED_PASSWORD_ACTOR,
  outOfScope,
  refuseConsoleAccount,
} from "../accounts/admin-audit.js";
import { accountTakenDown, isTakenDown } from "../accounts/takedown.js";
import { adminKeyDigest } from "../database/admin-key-digest.js";
import { adminActionEvent } from "../logging/admin-action-event.js";
import { signedInput, suppliedAdminKey } from "./admin-credential.js";
import {
  commandOf,
  covers,
  isGatewayMethod,
} from "./admin-gateway-commands.js";
import { createGrantAuthentication } from "./admin-grants.js";
import { assertDids, isExactInput } from "./gateway-inputs.js";
import { createGatewayLimits } from "./gateway-limits.js";
import { isCompressed } from "./ucan/container.js";

/** A service token whose key cannot be checked while the directory is down. */
const directoryUnavailable = () =>
  new HttpError(
    503,
    "UpstreamUnavailable",
    "The identity directory is unavailable",
  );

/** The answer a stock PDS gives for an OAuth failure: the error's headers,
 * status, name and description, and nothing else. */
const oauthRefusal = (res, error) => {
  for (const [name, value] of error.getResponseHeaders()) res.set(name, value);
  return new HttpError(error.status, error.error, error.error_description);
};

export const phaseOneUnsupported = [
  "com.atproto.server.createSession",
  "com.atproto.server.refreshSession",
  "com.atproto.server.deleteSession",
  "com.atproto.server.createAppPassword",
  "com.atproto.server.listAppPasswords",
  "com.atproto.server.revokeAppPassword",
  "com.atproto.server.getAccountInviteCodes",
  "com.atproto.server.checkAccountStatus",
  "com.atproto.server.reserveSigningKey",
  "com.atproto.server.requestEmailConfirmation",
  "com.atproto.server.confirmEmail",
  "com.atproto.server.requestEmailUpdate",
  "com.atproto.server.updateEmail",
  "com.atproto.server.requestPasswordReset",
  "com.atproto.server.resetPassword",
  "com.atproto.server.requestAccountDelete",
  "com.atproto.server.deleteAccount",
  "com.atproto.server.activateAccount",
  "com.atproto.server.deactivateAccount",
  "com.atproto.identity.requestPlcOperationSignature",
  "com.atproto.identity.signPlcOperation",
  "com.atproto.identity.submitPlcOperation",
  "com.atproto.temp.dereferenceScope",
  "com.atproto.temp.checkSignupQueue",
  "com.atproto.temp.requestPhoneVerification",
  "com.atproto.admin.sendEmail",
  "com.atproto.admin.updateAccountEmail",
  "com.atproto.admin.updateAccountPassword",
];
export const unsupported = [];

// The stock PDS allows these three for a taken-down account: they are what a
// migration away needs from Entryway.
const takendownMethods = new Set([
  "requestPlcOperationSignature",
  "signPlcOperation",
  "deactivateAccount",
]);

const plcMethods = new Set([
  "requestPlcOperationSignature",
  "signPlcOperation",
  "submitPlcOperation",
]);

/**
 * Decides whether an OAuth credential may call an account method Entryway
 * serves, using the stock PDS rules and refusal responses so clients written
 * for a stock PDS see the same errors. Returns the error to throw, or null.
 */
export function refuseOAuthAccountMethod(method, permissions) {
  if (["getSession", "checkAccountStatus"].includes(method)) return null;
  if (["requestEmailUpdate", "updateEmail"].includes(method))
    return new HttpError(
      403,
      "Forbidden",
      "Use the account manager interface to update email address associated with an account",
    );
  // A deactivated account cannot complete OAuth sign-in, so an app could never
  // hold a usable credential for reactivation.
  if (method === "activateAccount")
    return new HttpError(
      403,
      "Forbidden",
      "Account reactivation is not available with OAuth credentials. Sign in to your account management page to reactivate.",
    );
  try {
    if (method === "updateHandle")
      permissions.assertIdentity({ attr: "handle" });
    else if (plcMethods.has(method)) permissions.assertIdentity({ attr: "*" });
    else if (["requestEmailConfirmation", "confirmEmail"].includes(method))
      permissions.assertAccount({ attr: "email", action: "manage" });
    else if (method === "deactivateAccount")
      permissions.assertAccount({ attr: "status", action: "manage" });
    else
      return new HttpError(
        403,
        "Forbidden",
        "OAuth credentials are not supported for this endpoint",
      );
    return null;
  } catch (error) {
    // Stock PDS answers with the error's name and its message, which names the
    // permission the app must request.
    if (error?.name !== "ScopeMissingError") throw error;
    return new HttpError(403, "ScopeMissingError", error.message);
  }
}
const administratorRequired = () =>
  new HttpError(401, "AuthRequired", "Administrator credentials required");

const REFUSED_KEYS = 60;
const REFUSED_KEY_WINDOW_MS = 15 * 60_000;

/** Counts the keys that were refused (401), and the requests above the limit of
 * a PDS, by client address, for a window from the first of them. While an
 * address has reached the limit, every key from it is refused before it is
 * looked up. Any other credential passes. The
 * limiter of the library counts a request while it is open, so parallel
 * requests with a good key would reach the limit. */
function createRefusedKeyLimit(gatewayLimits) {
  const refusals = new MemoryStore();
  refusals.init({ windowMs: REFUSED_KEY_WINDOW_MS });
  const limit = async (req, res, next) => {
    if (!suppliedAdminKey(req)) return next();
    const seen = await refusals.get(refusedKeyAddress(req));
    if (!seen || seen.totalHits < REFUSED_KEYS) return next();
    const wait = seen.resetTime.getTime() - Date.now();
    res.set("Retry-After", String(Math.ceil(wait / 1000)));
    return next(
      new HttpError(
        429,
        "RateLimitExceeded",
        "Too many refused admin keys; try again later",
      ),
    );
  };
  // Like a limiter of the library. It forgets an address, or a PDS.
  limit.resetKey = async (key) => {
    await refusals.resetKey(key);
    await gatewayLimits.resetHost(key);
  };
  return { limit, count: (address) => refusals.increment(address) };
}

/** Whether a grant was refused only because this node has another signing key,
 * or none. A tool must not lose its other keys to that. It is known before any
 * signature is checked, so it costs little to find, except in a compressed
 * container. */
const isForeignGrant = ({ code }, { container }) =>
  code === "ucan_unconfigured" ||
  (code === "ucan_subject" && !isCompressed(container));

/** Read it before anything is awaited: a closed connection has no address. */
const refusedKeyAddress = (req) => ipKeyGenerator(req.ip ?? "");

const givenInput = (req) => (req.method === "POST" ? req.body : req.query);

/** The log line of a request with a delegated key, answered or refused. A read
 * is no change, so it has an event of its own, with the PDS of the key. Neither
 * says what was asked for: that can be an address. */
function logKeyRequest({ adminKey, method, res }, nsid, outcome) {
  if (!adminKey) return;
  const action = adminActionEvent({
    action: nsid,
    actorDid: adminKey.createdByDid,
    actorRole: "delegated-key",
    keyId: adminKey.id,
    operationId: res.locals.operationId,
    outcome,
  });
  console.info(
    JSON.stringify(
      method === "POST"
        ? action
        : { ...action, event: "admin.read", hostId: adminKey.hostId },
    ),
  );
}

export async function createProtocolRouting({
  app,
  db,
  config,
  accounts,
  accountAccess,
  oauth,
  legacy,
  adminKeys,
  adminUcanSigner,
  consoleRoleOf,
  adminAuthGuard,
}) {
  const fullLegacy = new Set([
    "createAppPassword",
    "getAccountInviteCodes",
    "requestEmailUpdate",
    "updateEmail",
    "requestAccountDelete",
    "activateAccount",
    "deactivateAccount",
    "requestPlcOperationSignature",
    "signPlcOperation",
    "createAccount",
  ]);
  const checkCredentialCreation = async (req, did) => {
    if (req.legacyCredential)
      await legacy.assertAccessCurrent(req.legacyCredential);
    if (!req.auth?.service) return;
    const revokedAt = await db.get("security:revoked-at", did);
    const releaseAt = Number(revokedAt) + 5 * 60_000;
    if (
      revokedAt &&
      (Date.now() < releaseAt ||
        new Date(req.auth.authenticatedAt).getTime() < releaseAt)
    )
      throw new HttpError(
        403,
        "ReauthenticationRequired",
        "Use the entryway account console or sign in directly to entryway; PDS credential creation is temporarily paused after a security change",
      );
  };
  const triggerOpportunisticDeparture = (account, method) => {
    if (method === "deactivateAccount" || method === "submitPlcOperation")
      return;
    if (typeof accounts.maybeObserveDeparture === "function") {
      void accounts.maybeObserveDeparture(account.did);
    }
  };
  /** Whether a DID document names a PDS of this fleet. Any fleet host counts:
   * a managed move names the target before the account row does. */
  const namesFleetHost = async (document) => {
    const endpoint = getPdsEndpoint(document);
    return (
      endpoint !== undefined &&
      (await accounts.associatedPds()).some(
        ({ plcEndpoint }) =>
          plcEndpoint !== null &&
          matchesManagedPlcEndpoint(endpoint, plcEndpoint),
      )
    );
  };
  const authenticate = async (req, nsid) => {
    const method = nsid.split(".").at(-1);
    if (schemeCredential(req.headers.authorization, "DPoP") !== undefined) {
      req.res.set("DPoP-Nonce", oauth.provider.nextDpopNonce());
      let payload;
      try {
        payload = await oauth.provider.authenticateRequest(
          req.method,
          new URL(req.originalUrl, config.issuer),
          req.headers,
          {
            audience: [
              ...new Set((await accounts.associatedPds()).map((p) => p.did)),
            ],
            scope: ["atproto"],
          },
        );
      } catch (error) {
        // A failure of our own storage is not the caller's fault. The library
        // wraps whatever it meets as an invalid token, so look for the failure
        // in the cause; it keeps its own status (a lock conflict is a 503).
        if (oauth.stores.isReplayFailure(error?.cause)) throw error.cause;
        // Anything else that is not an OAuth refusal is also a server error.
        if (!(error instanceof OAuthError)) throw error;
        throw oauthRefusal(req.res, error);
      }
      // Tokens are stateless so each PDS can verify them alone, which leaves a
      // revoked token usable until expiry. Calls Entryway serves itself make
      // the same stored-token check as a stock PDS, so revocation is immediate.
      const stored = oauth.stores.readStoredToken
        ? await oauth.stores.readStoredToken(payload.jti)
        : await oauth.stores.readToken(payload.jti);
      if (!stored || stored.data?.did !== payload.sub)
        throw oauthRefusal(
          req.res,
          new InvalidTokenError("DPoP", "Token has been revoked"),
        );
      const account = await accounts.get(payload.sub);
      if (account && isTakenDown(account))
        throw oauthRefusal(
          req.res,
          new InvalidTokenError("DPoP", "Token has been revoked"),
        );
      if (
        !account ||
        ["deleted", "provisioning", "departed"].includes(account.status)
      )
        throw new HttpError(403, "AccountUnavailable", "Account unavailable");
      const resource = await accounts.resourceFor(account);
      // No current PDS for the account is the server's state, not a fault of
      // the token.
      if (!resource)
        throw new HttpError(403, "AccountUnavailable", "Account unavailable");
      if (
        !(Array.isArray(payload.aud)
          ? payload.aud.includes(resource.did)
          : payload.aud === resource.did)
      )
        throw oauthRefusal(
          req.res,
          new InvalidTokenError(
            "DPoP",
            "Token audience does not match the account PDS",
          ),
        );
      if (req.body?.did && req.body.did !== account.did)
        throw new HttpError(
          403,
          "Forbidden",
          "Subject does not match credential",
        );
      req.permissions = new ScopePermissionsTransition(payload.scope);
      const refusal = refuseOAuthAccountMethod(method, req.permissions);
      if (refusal) throw refusal;
      req.auth = {
        did: account.did,
        kind: "oauth",
        authenticatedAt: new Date(payload.iat * 1000),
      };
      triggerOpportunisticDeparture(account, method);
      return account;
    }
    const token = schemeCredential(req.headers.authorization, "Bearer");
    if (!token || !/^\S+$/.test(token))
      throw new HttpError(
        401,
        "AuthRequired",
        "A supported authorization credential is required",
      );
    let did;
    let document;
    try {
      const { typ } = decodeProtectedHeader(token);
      if (typ === "at+jwt") {
        const credential = await legacy.verifyAccess(token, {
          full: fullLegacy.has(method),
          takendown: takendownMethods.has(method),
        });
        req.legacyCredential = credential;
        did = credential.account.did;
        req.auth = {
          did,
          kind: "legacy",
          authenticatedAt: new Date(),
          scope: credential.scope,
        };
      } else {
        let payload;
        let retainedSource = false;
        try {
          payload = await verifyJwt(
            token,
            config.serviceDid,
            nsid,
            async (iss) => {
              if (iss.includes("#"))
                throw new Error("Unsupported signing identity");
              document = await accounts.plcClient
                .getDocument(iss)
                .catch((error) => {
                  if (!isDirectoryOutage(error)) throw error;
                  throw directoryUnavailable();
                });
              const material = getVerificationMaterial(document, "atproto");
              if (!material) throw new Error("Missing signing key");
              return getDidKeyFromMultibase(material);
            },
          );
        } catch (error) {
          // After a public departure the retained source PDS forwards the
          // tool's deactivation signed with the former repository key, which
          // the moved DID document no longer names. Only that deactivation
          // may verify against the key of the last operation on the managed
          // host; every other method still needs the current key.
          if (
            method !== "deactivateAccount" ||
            error.error === "UpstreamUnavailable"
          )
            throw error;
          // Read the directory only for a token that could otherwise pass:
          // right audience and method, not yet expired.
          const { iss, aud, lxm, exp } = decodeJwt(token);
          const retainedKey =
            typeof iss === "string" &&
            !iss.includes("#") &&
            aud === config.serviceDid &&
            lxm === nsid &&
            Number.isInteger(exp) &&
            exp > Math.floor(Date.now() / 1000)
              ? await accounts.retainedSourceSigningKey(iss).catch((error_) => {
                  // Only an unreachable or failing directory is unavailable;
                  // absent, invalid or mismatching history stays a refusal.
                  throw error_?.code === "CustodyEvidenceUnavailable"
                    ? directoryUnavailable()
                    : error_;
                })
              : null;
          if (!retainedKey) throw error;
          payload = await verifyJwt(
            token,
            config.serviceDid,
            nsid,
            async () => retainedKey,
          );
          retainedSource = retainedKey;
        }
        did = payload.iss;
        req.auth = {
          did,
          kind: "legacy",
          authenticatedAt: new Date(payload.iat * 1000),
          service: true,
          ...(retainedSource ? { retainedSource } : {}),
        };
        const now = Math.floor(Date.now() / 1000);
        if (
          typeof payload.jti !== "string" ||
          !payload.jti ||
          !Number.isInteger(payload.iat) ||
          !Number.isInteger(payload.exp) ||
          payload.iat > now + 60 ||
          payload.exp - payload.iat > 300 ||
          payload.exp <= payload.iat
        )
          throw new Error("Invalid service token claims");
        const admitted = await db.admitServiceCredential({
          did,
          jti: payload.jti,
          expiresAt: payload.exp,
          now,
        });
        if (!admitted) throw new Error("Replayed service credential");
      }
    } catch (e) {
      if (e.status === 403 || e.error === "UpstreamUnavailable") throw e;
      throw new HttpError(
        401,
        "InvalidToken",
        "Invalid authorization credential",
      );
    }
    const account = await accounts.get(did);
    if (
      !account ||
      account.status === "deleted" ||
      account.status === "provisioning" ||
      account.status === "departed"
    )
      throw new HttpError(401, "AccountNotFound", "Account not found");
    // The document's key belongs to the host it names. Once that host is outside
    // the fleet, its tokens may only deactivate the copy left here.
    if (
      req.auth.service &&
      method !== "deactivateAccount" &&
      !(await namesFleetHost(document))
    ) {
      triggerOpportunisticDeparture(account, method);
      throw new HttpError(
        401,
        "InvalidToken",
        "The DID document does not name a PDS of this Entryway",
      );
    }
    // Covers service tokens, which is how the PDS forwards these methods. The
    // stock PDS also delivers operator mail to a taken-down recipient; only the
    // service token is let through, never a user credential.
    const operatorMail =
      nsid === "com.atproto.admin.sendEmail" && req.auth.service;
    if (isTakenDown(account) && !takendownMethods.has(method) && !operatorMail)
      throw accountTakenDown();
    // The signature proves control of the user's repository key; never trust a
    // body.did supplied independently of that verified subject.
    if (req.body?.did && req.body.did !== did)
      throw new HttpError(
        403,
        "Forbidden",
        "Subject does not match credential",
      );
    if (method === "createAppPassword") await checkCredentialCreation(req, did);
    triggerOpportunisticDeparture(account, method);
    return account;
  };
  const gatewayLimits = createGatewayLimits();
  const refusedKeys = createRefusedKeyLimit(gatewayLimits);
  const mountXrpc = (nsid, verb, fn) => {
    const limits = isGatewayMethod(nsid) ? [refusedKeys.limit] : [];
    app[verb](`/xrpc/${nsid}`, ...limits, async (req, res, next) => {
      try {
        if (
          req.body !== undefined &&
          (!req.body || typeof req.body !== "object" || Array.isArray(req.body))
        )
          throw new HttpError(
            400,
            "InvalidRequest",
            "Expected an object request body",
          );
        req.body ??= {};
        res.set("Cache-Control", "no-store");
        const answer = (await fn(req)) ?? {};
        logKeyRequest(req, nsid, "ok");
        res.json(answer);
      } catch (e) {
        logKeyRequest(req, nsid, e.error ?? e.code ?? "RequestFailed");
        next(e);
      }
    });
  };
  const route = (verb, name, fn) => mountXrpc(`com.atproto.${name}`, verb, fn);
  // Methods Entryway defines itself; their lexicons are in `lexicons/`.
  const entrywayRoute = (verb, name, fn) =>
    mountXrpc(`org.hypercerts.entryway.${name}`, verb, fn);
  const authenticatedRoute = (verb, name, fn) =>
    route(verb, name, async (req) => {
      const account = await authenticate(req, `com.atproto.${name}`);
      if (name === "server.createAppPassword") {
        // Authorization and the local credential mutation must share the
        // transaction now that checking authority can yield to another request.
        return accounts.serialized(
          account.did,
          () =>
            db.transact(async () => {
              await checkCredentialCreation(req, account.did);
              return fn(req, account);
            }),
          {
            kind: "create-app-password",
            request: {
              name: req.body?.name,
              privileged: req.body?.privileged === true,
            },
          },
        );
      }
      if (req.legacyCredential)
        await legacy.assertAccessCurrent(req.legacyCredential);
      return fn(req, account);
    });
  const migrationPrincipal = async (req) => {
    const session = await oauth.requireSession(req);
    if (session?.emailVerified) {
      const resolution = await accountAccess.resolveBoundAccounts(session);
      if (resolution.kind === "unbound")
        throw new HttpError(404, "AccountNotFound", "Account not found");
      if (resolution.kind === "selection-required")
        throw new HttpError(
          409,
          "AccountSelectionRequired",
          "Choose a linked account before continuing",
        );
      const account = resolution.account;
      const browser = await oauth.loadBrowser(req, req.res);
      oauth.checkCsrf(req, browser);
      return {
        did: account.did,
        userId: session.userId,
        sessionId: session.sessionId,
        kind: "better-auth",
        authenticatedAt: new Date(session.authenticatedAt),
      };
    }
    await authenticate(req, "com.atproto.server.createAccount");
    if (req.auth.service)
      throw new HttpError(
        403,
        "ReauthenticationRequired",
        "Use a tracked entryway session for account migration",
      );
    return req.auth;
  };
  const admin = async (req, did) => {
    const supplied = canonicalBasic(req.headers.authorization);
    if (!supplied) {
      throw new HttpError(
        401,
        "AuthRequired",
        "Administrator credentials required",
      );
    }
    if (adminAuthGuard) await adminAuthGuard.assertAllowed(req);
    const basicCredentials = Buffer.from(
      `admin:${config.adminPassword}`,
    ).toString("base64");
    if (!equalSecret(supplied, `Basic ${basicCredentials}`)) {
      if (adminAuthGuard) await adminAuthGuard.recordFailure(req);
      throw new HttpError(
        401,
        "AuthRequired",
        "Administrator credentials required",
      );
    }
    return {
      did,
      kind: "admin",
      authenticatedAt: new Date(),
      admin: SHARED_PASSWORD_ACTOR,
    };
  };
  const authenticateGrant = createGrantAuthentication({
    rootDid: adminUcanSigner?.did(),
    adminKeys,
    recordOnce: (nonce, timeFrame) =>
      oauth.stores.unique("ucan-invocation", nonce, timeFrame),
  });
  /** The valid key that was supplied, and by what the request exceeds it, or
   * why there is none. `input` is what the method must answer from. */
  const authenticateKey = async (req, supplied, nsid, address) => {
    // Every request with a delegated credential passes here, before anything
    // that it asks for. One above the limit counts as a refused key: whoever
    // goes on is stopped before the next key is looked up or verified.
    const admit = async (key) => {
      req.adminKey = key;
      try {
        await gatewayLimits.countRequest(key.hostId, req.res);
      } catch (error) {
        await refusedKeys.count(address);
        throw error;
      }
    };
    if (supplied.container === undefined) {
      const key = await adminKeys.authenticate(
        supplied.id,
        adminKeyDigest(supplied),
      );
      if (!key) return { refused: {} };
      await admit(key);
      return {
        key,
        input: givenInput(req),
        exceeded: covers(key.capabilities, commandOf(nsid)) ? null : "method",
      };
    }
    const input = signedInput(req);
    const outcome = await authenticateGrant(
      supplied.container,
      { command: commandOf(nsid), input, isExact: isExactInput(nsid, input) },
      admit,
    );
    if (!outcome.refused) return { ...outcome, input };
    // One that was used before was admitted, and is refused as any other.
    req.adminKey = undefined;
    const { operationId } = req.res.locals;
    console.info(
      JSON.stringify({
        event: "admin.key_refused",
        ...outcome.refused,
        operationId,
      }),
    );
    return outcome;
  };
  /** The valid delegated key in the request, for its own PDS only, or null.
   * `assertCovers` comes before anything that it does, and refuses what is no
   * request of the method as well. */
  const keyCaller = async (req, nsid) => {
    const supplied = suppliedAdminKey(req);
    if (!supplied) return null;
    const address = refusedKeyAddress(req);
    const { refused, key, exceeded, input } = await authenticateKey(
      req,
      supplied,
      nsid,
      address,
    );
    if (refused) {
      if (!isForeignGrant(refused, supplied)) await refusedKeys.count(address);
      return null;
    }
    const assertCovers = () => {
      if (exceeded)
        throw new HttpError(
          403,
          "Forbidden",
          `This key does not allow that ${exceeded}`,
        );
      assertDids(nsid, input);
    };
    // On the transaction it is called in, where the key can be revoked since.
    const assertUsable = async () => {
      try {
        await adminKeys.assertUsable(key.id);
      } catch (error) {
        if (error.message !== "AdminKeyUnusable") throw error;
        await refusedKeys.count(address);
        throw administratorRequired();
      }
    };
    const assertHost = (hostId, subject = "account") => {
      if (hostId !== key.hostId) throw outOfScope(subject);
    };
    const actor = {
      did: key.createdByDid,
      role: "delegated-key",
      keyId: key.id,
    };
    const authority = {
      hostScoped: true,
      // It does not matter who made the key: whoever holds it could sign in as
      // the account.
      async authorizeChange(change, did, hostId) {
        await assertUsable();
        assertHost(hostId);
        await refuseConsoleAccount(change, did, consoleRoleOf);
      },
      async authorizeHosts(hostIds, subject) {
        await assertUsable();
        for (const hostId of hostIds) assertHost(hostId, subject);
      },
      async currentHostIds() {
        await assertUsable();
        return [key.hostId];
      },
    };
    return {
      keyId: key.id,
      hostId: key.hostId,
      hostIds: [key.hostId],
      input,
      assertCovers,
      authority: { actor, ...authority },
      actorFor: (did) => ({
        did,
        kind: "admin",
        authenticatedAt: new Date(),
        admin: actor,
        ...authority,
      }),
      /** Refuses a key for an account elsewhere, and for one that does not
       * exist, before anything is said about it. */
      assertHost,
      whileCallingPds: (work) =>
        gatewayLimits.whileCallingPds(key.hostId, req.res, work),
    };
  };
  /** Who calls a stock administrator method that a delegated key may reach: the
   * shared password, for every PDS, or a key whose capabilities cover the
   * method. Nothing tells why a key is refused. The method reads its input from
   * the caller, and not from the request. */
  const adminCaller = async (req, nsid) => {
    if (suppliedAdminKey(req)) {
      const caller = await keyCaller(req, nsid);
      if (!caller) throw administratorRequired();
      caller.assertCovers();
      return caller;
    }
    const principal = await admin(req);
    const input = givenInput(req);
    assertDids(nsid, input);
    return {
      hostId: null,
      hostIds: undefined,
      input,
      authority: { actor: principal.admin },
      actorFor: (did) => ({ ...principal, did }),
      assertHost() {},
      whileCallingPds: (work) => work(),
    };
  };
  /** The same keys and the same limit for a method that the admin feature
   * mounts. */
  const adminKeyAccess = {
    limit: refusedKeys.limit,
    /** Null when the request holds something other than a key. */
    async authenticate(req, nsid) {
      if (!suppliedAdminKey(req)) return null;
      const caller = await keyCaller(req, nsid);
      if (!caller) throw administratorRequired();
      return caller;
    },
  };
  return {
    authenticate,
    route,
    entrywayRoute,
    authenticatedRoute,
    migrationPrincipal,
    admin,
    adminCaller,
    adminKeyAccess,
  };
}

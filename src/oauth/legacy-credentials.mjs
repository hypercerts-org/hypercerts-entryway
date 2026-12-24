import { createHmac, randomBytes, randomInt } from "node:crypto";
import {
  ATPROTO_APP_SCRYPT_FORMAT,
  ATPROTO_SCRYPT_FORMAT,
  deriveAtprotoScryptKey,
  formatAtprotoAppPassword,
  hashPassword,
  isValidAtprotoScryptHash,
  matchAtprotoAppPassword,
  verifyAtprotoScryptPassword,
  verifyPassword as checkPassword,
} from "../authentication/password-crypto.mjs";
import {
  isStorableAppPasswordName,
  MAX_APP_PASSWORDS,
} from "../accounts/app-password-rules.js";
import { importJWK, jwtVerify, SignJWT } from "jose";
import { HttpError } from "../http/http-error.mjs";
import { didDocForSession } from "../plc/session-document.js";
import {
  invalidateLegacyFamilies,
  invalidateLegacyFamily,
  listImportedLegacyApps,
  listLegacyApps,
  removeLegacyApps,
  removeLegacyPasswordAuthority,
  revokeLegacyFamilies,
} from "../database/drizzle/legacy-authority.js";
import { schemeCredential } from "../http/authorization-scheme.js";
import { accountTakenDown, isTakenDown } from "../accounts/takedown.js";

export const LEGACY_SCOPES = Object.freeze({
  access: "com.atproto.access",
  app: "com.atproto.appPass",
  privilegedApp: "com.atproto.appPassPrivileged",
  refresh: "com.atproto.refresh",
  takendown: "com.atproto.takendown",
});
const ACCESS_SECONDS = 5 * 60;
// A takendown session cannot be refreshed and a migration away takes longer
// than an ordinary access token lives; the stock PDS issues two hours.
const TAKENDOWN_ACCESS_SECONDS = 2 * 60 * 60;
const REFRESH_SECONDS = 90 * 24 * 60 * 60;
const AUTH_WINDOW = 5 * 60;
const AUTH_ATTEMPTS = 10;
const now = () => Math.floor(Date.now() / 1000);
const identifier = () => randomBytes(32).toString("base64url");
const invalid = () =>
  new HttpError(400, "InvalidToken", "Invalid legacy session credential");
const revoked = () =>
  new HttpError(400, "ExpiredToken", "Session expired or was revoked");
const denied = () =>
  new HttpError(
    401,
    "AuthenticationRequired",
    "Invalid identifier or password",
  );

/** Entryway-owned legacy credentials. Callers authorize account-management operations.
 * Refresh tokens contain random IDs, never passwords; only their IDs/history are stored.
 * Access is stateless at stock PDS, but account operations here also require a live family.
 */
export async function createLegacy({
  db,
  config,
  accounts,
  // Overridable only so tests can observe that every sign-in path runs the same
  // derivations; production always uses the defaults.
  checks = {
    betterAuthPassword: checkPassword,
    atprotoPassword: verifyAtprotoScryptPassword,
    atprotoAppPassword: matchAtprotoAppPassword,
  },
}) {
  const signingKey = await importJWK(config.jwtJwk, "ES256K");
  const { d, ...publicJwk } = config.jwtJwk;
  const verificationKey = await importJWK(publicJwk, "ES256K");
  // A keyed digest supports constant-work lookup of high-entropy app passwords.
  // Domain separation prevents reuse of the JWT private-key bytes as a raw hash.
  const appHashKey = createHmac("sha256", Buffer.from(d, "base64url"))
    .update("legacy-app-password/v1")
    .digest();
  const dummyPasswordHash = await hashPassword(randomBytes(32).toString("hex"));
  const dummyAtprotoSalt = randomBytes(16).toString("hex");
  const dummyAtprotoHash = `${dummyAtprotoSalt}:${(
    await deriveAtprotoScryptKey(
      randomBytes(32).toString("hex"),
      dummyAtprotoSalt,
    )
  ).toString("hex")}`;
  const get = async (namespace, key) =>
    await db.get(`legacy:${namespace}`, key);
  const set = async (namespace, key, value) =>
    await db.set(`legacy:${namespace}`, key, value);
  const del = async (namespace, key) =>
    await db.delete(`legacy:${namespace}`, key);
  const list = async (namespace) => await db.list(`legacy:${namespace}`);
  const transaction = async (fn) => await db.transact(fn);
  const appDigest = (did, password) =>
    createHmac("sha256", appHashKey)
      .update(`${did}\0${password}`)
      .digest("hex");
  const canonicalAppPassword = (password) => {
    if (typeof password !== "string") return null;
    const normalized = password.replaceAll("-", "").toLowerCase();
    return /^[a-z]{16}$/.test(normalized) ? normalized : null;
  };
  const accountFor = async (
    did,
    { allowDeactivated = false, allowTakendown = false } = {},
  ) => {
    const account = await accounts.get(did);
    if (
      !account ||
      !["active", ...(allowDeactivated ? ["deactivated"] : [])].includes(
        account.status,
      )
    )
      throw new HttpError(403, "AccountUnavailable", "Account is unavailable");
    if (isTakenDown(account) && !allowTakendown) throw accountTakenDown();
    if (!(await resourceFor(account)))
      throw new HttpError(
        403,
        "AccountUnavailable",
        "Account PDS is unavailable",
      );
    return account;
  };
  const resourceFor = async (account) => accounts.resourceFor(account);
  const pdsDid = async (account) => {
    const pds = await resourceFor(account);
    if (!pds)
      throw new HttpError(
        403,
        "AccountUnavailable",
        "Account PDS is unavailable",
      );
    return pds.did;
  };
  const audiences = async () => [
    ...new Set((await accounts.associatedPds()).map((pds) => pds.did)),
  ];
  const appsFor = (did) => listLegacyApps(db, did);
  const familyActive = (family) =>
    family && !family.revokedAt && family.expiresAt > now();
  const revokeAccount = async (did, { credentials = false } = {}) =>
    await transaction(async () => {
      await revokeLegacyFamilies(db, did, "account-revoked");
      if (credentials) await removeLegacyApps(db, did);
    });
  const hasPassword = async (did) => Boolean(await get("passwords", did));
  const checkedPassword = (password) => {
    if (
      typeof password !== "string" ||
      password.length < 12 ||
      password.length > 256
    )
      throw new HttpError(
        400,
        "InvalidPassword",
        "Use a password between 12 and 256 characters",
      );
    return password;
  };
  const setPassword = async (did, password) => {
    // Its callers are gated, and a taken-down user may still reset a password.
    const allowed = { allowDeactivated: true, allowTakendown: true };
    await accountFor(did, allowed);
    const hash = await hashPassword(checkedPassword(password));
    await transaction(async () => {
      await accountFor(did, allowed);
      await set("passwords", did, {
        hash,
        revision: identifier(),
        updatedAt: new Date(),
      });
      await revokeLegacyFamilies(db, did, "password-changed");
    });
  };
  // The first password of an incoming arrival's own placed account. The credential
  // cannot sign in until the account is active. Hashing happens first; one
  // authority transaction (serialized across nodes) then installs it only while
  // the account is still the pending arrival and has no password. This is not a
  // password change, so no credential family is revoked, and a late or repeated
  // installer never overwrites a password or touches an activated account.
  // `assertOwner` runs inside that same transaction, before the insert, and
  // throws when the caller's operation owner or arrival state is stale.
  const installInitialPassword = async (
    did,
    password,
    { isPending, assertOwner },
  ) => {
    const hash = await hashPassword(checkedPassword(password));
    return await transaction(async () => {
      const account = await accounts.get(did);
      if (
        !account ||
        account.status !== "provisioning" ||
        !(await isPending(account)) ||
        (await get("passwords", did))
      )
        return false;
      if (assertOwner) await assertOwner();
      await set("passwords", did, {
        hash,
        revision: identifier(),
        updatedAt: new Date(),
      });
      return true;
    });
  };
  const removePassword = async (did) =>
    await transaction(() =>
      removeLegacyPasswordAuthority(db, did, "password-removed"),
    );
  const countAttempt = async (key) =>
    await transaction(async () => {
      const timestamp = now();
      const row = await get("auth-limits", key);
      const limit =
        row && row.expiresAt > timestamp
          ? row
          : { attempts: 0, expiresAt: timestamp + AUTH_WINDOW };
      if (limit.attempts >= AUTH_ATTEMPTS)
        throw new HttpError(
          429,
          "RateLimitExceeded",
          "Too many sign-in attempts; retry in five minutes",
          {
            retryAfterSeconds: Math.max(
              1,
              Math.ceil((limit.expiresAt - timestamp) / 1000),
            ),
          },
        );
      await set("auth-limits", key, { ...limit, attempts: limit.attempts + 1 });
    });
  // `credential` is an imported atproto-scrypt-v1 credential, or null when the
  // account has none; null still derives against a throwaway hash.
  const atprotoPasswordMatches = async (did, password, credential) => {
    const validInput =
      typeof password === "string" &&
      password.length > 0 &&
      password.length <= 512;
    const valid = await checks.atprotoPassword(
      validInput ? password : "invalid-password",
      isValidAtprotoScryptHash(credential?.hash)
        ? credential.hash
        : dummyAtprotoHash,
    );
    if (!(credential && validInput && valid)) return false;
    const current = await get("passwords", did);
    if (current?.revision !== credential.revision) return false;
    const upgradedHash = await hashPassword(password);
    return await transaction(async () => {
      const latest = await get("passwords", did);
      if (!latest || latest.revision !== credential.revision) return false;
      if (latest.format === ATPROTO_SCRYPT_FORMAT) {
        await set("passwords", did, {
          hash: upgradedHash,
          revision: credential.revision,
          updatedAt: latest.updatedAt,
          upgradedAt: new Date(),
        });
      }
      return true;
    });
  };
  // `credential` is a Better Auth credential, or null when the account has none;
  // null still verifies against a throwaway hash.
  const betterAuthPasswordMatches = async (did, password, credential) => {
    const maxLength = credential?.upgradedAt !== undefined ? 512 : 256;
    const validInput =
      typeof password === "string" &&
      password.length > 0 &&
      password.length <= maxLength;
    const valid = await checks.betterAuthPassword({
      hash: credential?.hash ?? dummyPasswordHash,
      password: validInput ? password : "invalid-password",
    });
    return Boolean(
      validInput &&
      valid &&
      credential &&
      (await get("passwords", did))?.revision === credential.revision,
    );
  };
  // Every attempt, for any identifier and whichever kind of credential the
  // account holds, runs one Better Auth verification and one atproto-scrypt
  // derivation (each against a throwaway hash where the account has no such
  // credential), so the work does not reveal whether or how an account exists.
  const passwordMatches = async (did, password, credential) => {
    const imported = credential?.format === ATPROTO_SCRYPT_FORMAT;
    const nativeMatch = await betterAuthPasswordMatches(
      did,
      password,
      imported ? null : credential,
    );
    const importedMatch = await atprotoPasswordMatches(
      did,
      password,
      imported ? credential : null,
    );
    return imported ? importedMatch : nativeMatch;
  };
  // An app-password-shaped input always costs one scrypt derivation, whatever
  // the account and however many imported app passwords it holds.
  const findImportedAppPassword = async (did, password) => {
    if (formatAtprotoAppPassword(password) === null) return null;
    const importedApps = did
      ? (await listImportedLegacyApps(db, did)).filter(
          ({ value }) => value?.format === ATPROTO_APP_SCRYPT_FORMAT,
        )
      : [];
    const index = await checks.atprotoAppPassword(
      did,
      password,
      importedApps.map(({ value }) => value.hash),
    );
    return index === -1 ? null : importedApps[index].value;
  };
  const findAppPassword = async (did, password) => {
    const appPassword = canonicalAppPassword(password);
    const hmacApp =
      did && appPassword
        ? await get("apps", appDigest(did, appPassword))
        : null;
    return hmacApp ?? (await findImportedAppPassword(did, password));
  };
  const verifyPassword = async (did, password) => {
    await countAttempt(did);
    const row = await accounts.get(did);
    const credential =
      row && ["active", "deactivated"].includes(row.status)
        ? await get("passwords", did)
        : null;
    return passwordMatches(did, password, credential);
  };
  const singleAccountForEmail = async (email) => {
    const rows = await accounts.storage.listByEmail(email);
    return rows.length === 1 ? rows[0] : null;
  };
  // `mainPasswordOnly` leaves app passwords out for every account alike, so the
  // work still does not depend on the account.
  const authenticate = async (
    input,
    password,
    { mainPasswordOnly = false, ...options } = {},
  ) => {
    const normalized =
      typeof input === "string" ? input.trim().toLowerCase() : "";
    if (!normalized || normalized.length > 320) throw denied();
    // A shared email cannot pick one password among several DIDs. Treat it
    // like an unknown identifier so the response never reveals the sharing;
    // those users sign in with their handle or DID.
    const initialAccount = normalized.includes("@")
      ? await singleAccountForEmail(normalized)
      : await accounts.get(normalized);
    const did = initialAccount?.did;
    const attemptKey =
      did ??
      `unknown:${createHmac("sha256", appHashKey).update(normalized).digest("hex")}`;
    await countAttempt(attemptKey);
    const credential = did ? await get("passwords", did) : null;
    const mainPassword = await passwordMatches(did, password, credential);
    const app = mainPasswordOnly ? null : await findAppPassword(did, password);
    if (!mainPassword && !app) throw denied();
    // Like the stock PDS, a taken-down account signs in with its main password only.
    if (!mainPassword && isTakenDown(initialAccount)) throw denied();
    const account = await accountFor(did, options);
    return {
      account,
      ...(mainPassword
        ? { passwordRevision: credential.revision }
        : { appPasswordName: app.name, appPasswordId: app.id }),
    };
  };
  const credentialScope = async (account, appPasswordId) => {
    if (isTakenDown(account)) {
      // Only the main password opens a takendown session, even when the
      // takedown landed after the app password was verified.
      if (appPasswordId) throw denied();
      return LEGACY_SCOPES.takendown;
    }
    if (!appPasswordId) return LEGACY_SCOPES.access;
    const app = (await appsFor(account.did)).find(
      ({ value }) => value.id === appPasswordId,
    )?.value;
    if (!app) throw revoked();
    return app.privileged ? LEGACY_SCOPES.privilegedApp : LEGACY_SCOPES.app;
  };
  const currentAccount = async (family) => {
    // A takedown ends every family of the other scopes, and its reversal ends
    // the takendown one.
    const account = await accountFor(family.did, {
      allowDeactivated: true,
      allowTakendown: family.scope === LEGACY_SCOPES.takendown,
    });
    if (family.pdsDid !== (await pdsDid(account))) throw revoked();
    if ((await credentialScope(account, family.appPasswordId)) !== family.scope)
      throw revoked();
    return account;
  };
  const sessionDetails = async (account) => ({
    did: account.did,
    handle: account.handle,
    email: account.email,
    emailConfirmed: account.emailVerified !== false,
    didDoc: await didDocForSession(accounts.plcClient, account.did),
    active: account.status === "active" && !isTakenDown(account),
    ...(isTakenDown(account)
      ? { status: "takendown" }
      : account.status === "deactivated"
        ? { status: "deactivated" }
        : {}),
  });
  const tokensFor = async (family, refreshId, issuedAt) => {
    const base = (scope, typ, audience, id, expiresAt) =>
      new SignJWT({ scope, sid: family.id })
        .setProtectedHeader({ typ, alg: "ES256K" })
        .setIssuer(config.issuer)
        .setSubject(family.did)
        .setAudience(audience)
        .setIssuedAt(issuedAt)
        .setExpirationTime(expiresAt)
        .setJti(id)
        .sign(signingKey);
    const [accessJwt, refreshJwt] = await Promise.all([
      base(
        family.scope,
        "at+jwt",
        family.pdsDid,
        identifier(),
        issuedAt +
          (family.scope === LEGACY_SCOPES.takendown
            ? TAKENDOWN_ACCESS_SECONDS
            : ACCESS_SECONDS),
      ),
      base(
        LEGACY_SCOPES.refresh,
        "refresh+jwt",
        config.serviceDid,
        refreshId,
        family.expiresAt,
      ),
    ]);
    return { accessJwt, refreshJwt };
  };
  /** Refuses when the password changed after it was verified. */
  const assertPasswordCurrent = async (did, revision) => {
    if ((await get("passwords", did))?.revision !== revision) throw denied();
  };
  const issueSession = async (
    authenticated,
    { allowTakendown = false } = {},
  ) => {
    const initialAccount = await accountFor(authenticated.account.did, {
      allowDeactivated: true,
      allowTakendown,
    });
    const timestamp = now();
    const family = {
      id: identifier(),
      did: initialAccount.did,
      pdsDid: await pdsDid(initialAccount),
      scope: await credentialScope(initialAccount, authenticated.appPasswordId),
      ...(authenticated.appPasswordId
        ? {
            appPasswordId: authenticated.appPasswordId,
            appPasswordName: authenticated.appPasswordName,
          }
        : {}),
      currentJti: identifier(),
      createdAt: timestamp,
      lastRefreshedAt: timestamp,
      expiresAt: timestamp + REFRESH_SECONDS,
    };
    // Remote DID resolution and signing complete before the atomic persistence step.
    const [details, tokens] = await Promise.all([
      sessionDetails(initialAccount),
      tokensFor(family, family.currentJti, timestamp),
    ]);
    await transaction(async () => {
      await currentAccount(family);
      if (authenticated.passwordRevision)
        await assertPasswordCurrent(family.did, authenticated.passwordRevision);
      await set("sessions", family.id, family);
      await set("refresh", family.currentJti, {
        familyId: family.id,
        did: family.did,
        expiresAt: family.expiresAt,
      });
    });
    return { ...details, ...tokens };
  };
  const createSession = async ({
    identifier: login,
    password,
    authFactorToken,
    allowTakendown,
  } = {}) => {
    if (authFactorToken !== undefined && authFactorToken !== "")
      throw new HttpError(
        400,
        "AuthFactorTokenUnsupported",
        "Legacy second-factor enrollment is not configured",
      );
    const takendown = allowTakendown === true;
    return issueSession(
      await authenticate(login, password, {
        allowDeactivated: true,
        allowTakendown: takendown,
      }),
      { allowTakendown: takendown },
    );
  };
  // Trusted server callers only: this method deliberately performs no password check.
  const createAccountSession = async (did) =>
    issueSession({
      account: await accountFor(did, { allowDeactivated: true }),
    });
  const parseToken = async (input, kind, { allowExpired = false } = {}) => {
    const token = schemeCredential(input, "Bearer") ?? input;
    if (
      typeof token !== "string" ||
      token.length > 8192 ||
      !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)
    )
      throw invalid();
    try {
      const { payload, protectedHeader } = await jwtVerify(
        token,
        verificationKey,
        {
          algorithms: ["ES256K"],
          typ: kind === "refresh" ? "refresh+jwt" : "at+jwt",
          issuer: config.issuer,
          audience: kind === "refresh" ? config.serviceDid : await audiences(),
          requiredClaims: ["sub", "aud", "iat", "exp", "jti", "sid"],
          ...(allowExpired ? { clockTolerance: Infinity } : {}),
        },
      );
      if (
        protectedHeader.typ !==
          (kind === "refresh" ? "refresh+jwt" : "at+jwt") ||
        protectedHeader.kid !== undefined ||
        typeof payload.sub !== "string" ||
        typeof payload.aud !== "string" ||
        !Number.isInteger(payload.iat) ||
        !Number.isInteger(payload.exp) ||
        payload.iat > now() + 60 ||
        payload.exp <= payload.iat ||
        payload.exp - payload.iat >
          (kind === "refresh"
            ? REFRESH_SECONDS
            : payload.scope === LEGACY_SCOPES.takendown
              ? TAKENDOWN_ACCESS_SECONDS
              : ACCESS_SECONDS) ||
        !/^[\w-]{43}$/.test(payload.jti) ||
        !/^[\w-]{43}$/.test(payload.sid) ||
        payload.cnf !== undefined ||
        payload.lxm !== undefined ||
        payload.nbf !== undefined ||
        (kind === "refresh"
          ? payload.scope !== LEGACY_SCOPES.refresh
          : ![
              LEGACY_SCOPES.access,
              LEGACY_SCOPES.app,
              LEGACY_SCOPES.privilegedApp,
              LEGACY_SCOPES.takendown,
            ].includes(payload.scope))
      )
        throw invalid();
      return payload;
    } catch (error) {
      if (error.code === "ERR_JWT_EXPIRED") throw revoked();
      throw invalid();
    }
  };
  const refreshFamily = async (payload) => {
    const token = await get("refresh", payload.jti);
    const family = await get("sessions", payload.sid);
    if (
      !token ||
      !family ||
      token.familyId !== family.id ||
      token.did !== payload.sub ||
      family.did !== payload.sub ||
      token.expiresAt !== payload.exp ||
      family.expiresAt !== payload.exp
    )
      return { error: invalid() };
    if (!familyActive(family)) return { error: revoked() };
    if (token.usedAt || family.currentJti !== payload.jti) {
      await invalidateLegacyFamily(db, family, "refresh-replayed");
      return { error: revoked() };
    }
    return { family };
  };
  // `resolve` supplies the account for one family. Ordinary refresh requires a
  // live account; migration-tracked refresh supplies its own pending-arrival checks.
  const refreshWith = async (input, resolve) => {
    const payload = await parseToken(input, "refresh");
    const initial = await transaction(async () => await refreshFamily(payload));
    if (initial.error) throw initial.error;
    const account = await resolve.account(initial.family);
    const timestamp = now();
    const nextId = identifier();
    const [details, tokens] = await Promise.all([
      resolve.details(account),
      tokensFor(initial.family, nextId, timestamp),
    ]);
    const committed = await transaction(async () => {
      const current = await refreshFamily(payload);
      if (current.error) return current;
      await resolve.account(current.family);
      await set("refresh", payload.jti, {
        ...(await get("refresh", payload.jti)),
        usedAt: timestamp,
      });
      await set("refresh", nextId, {
        familyId: current.family.id,
        did: account.did,
        expiresAt: current.family.expiresAt,
      });
      await set("sessions", current.family.id, {
        ...current.family,
        currentJti: nextId,
        lastRefreshedAt: timestamp,
      });
      return { ok: true };
    });
    if (committed.error) throw committed.error;
    return { ...details, ...tokens };
  };
  const refreshSession = async (input) =>
    await refreshWith(input, {
      account: async (family) => {
        const account = await currentAccount(family);
        // The stock PDS does not refresh a takendown session either.
        if (isTakenDown(account)) throw accountTakenDown();
        return account;
      },
      details: sessionDetails,
    });
  const deleteSession = async (input) => {
    const payload = await parseToken(input, "refresh", { allowExpired: true });
    await transaction(async () => {
      const token = await get("refresh", payload.jti);
      const family = await get("sessions", payload.sid);
      if (
        !token ||
        !family ||
        token.familyId !== family.id ||
        family.did !== payload.sub ||
        token.did !== payload.sub ||
        token.expiresAt !== payload.exp
      )
        throw invalid();
      // A valid old/expired refresh credential may revoke its family, never another one.
      await invalidateLegacyFamily(db, family, "logout");
    });
    return {};
  };
  const verifiedAccess = new WeakMap();
  const currentAccess = async (
    payload,
    { full = false, takendown = false } = {},
  ) => {
    if (payload.exp <= now()) throw revoked();
    if (payload.scope === LEGACY_SCOPES.takendown && !takendown)
      throw invalid();
    const family = await get("sessions", payload.sid);
    if (!familyActive(family)) throw revoked();
    if (
      family.did !== payload.sub ||
      family.pdsDid !== payload.aud ||
      family.scope !== payload.scope
    )
      throw invalid();
    const account = await currentAccount(family);
    if (
      full &&
      payload.scope !== LEGACY_SCOPES.access &&
      !(takendown && payload.scope === LEGACY_SCOPES.takendown)
    )
      throw new HttpError(
        403,
        "InsufficientScope",
        "A main-password session is required",
      );
    const credential = {
      account,
      scope: payload.scope,
      ...(family.appPasswordName
        ? { appPasswordName: family.appPasswordName }
        : {}),
    };
    verifiedAccess.set(credential, { payload, full, takendown });
    return credential;
  };
  const verifyAccess = async (input, options = {}) =>
    await currentAccess(await parseToken(input, "access"), options);
  // HTTP authentication awaits before invoking its route callback. A reset can
  // revoke the family during that boundary, so credential creation calls this
  // check inside the credential mutation transaction. Only an
  // object returned by this verifier carries the private verified-claims binding.
  const assertAccessCurrent = async (credential) => {
    const verified = verifiedAccess.get(credential);
    if (!verified) throw invalid();
    return await currentAccess(verified.payload, {
      full: verified.full,
      takendown: verified.takendown,
    });
  };
  const createAppPassword = async (did, { name, privileged = false } = {}) => {
    await accountFor(did);
    if (!isStorableAppPasswordName(name))
      throw new HttpError(
        400,
        "InvalidRequest",
        "Use an app-password name between 1 and 64 characters",
      );
    if (typeof privileged !== "boolean")
      throw new HttpError(
        400,
        "InvalidRequest",
        "privileged must be a boolean",
      );
    const normalizedName = name.trim();
    const password = Array.from({ length: 16 }, () =>
      String.fromCharCode(97 + randomInt(26)),
    ).join("");
    const createdAt = new Date().toISOString();
    await transaction(async () => {
      await accountFor(did);
      const existing = await appsFor(did);
      if (existing.some(({ value }) => value.name === normalizedName))
        throw new HttpError(
          400,
          "AppPasswordAlreadyExists",
          "An app password already uses this name",
        );
      if (existing.length >= MAX_APP_PASSWORDS)
        throw new HttpError(
          400,
          "AppPasswordLimit",
          "Revoke an app password before creating another",
        );
      await set("apps", appDigest(did, password), {
        id: identifier(),
        did,
        name: normalizedName,
        createdAt,
        privileged,
      });
    });
    return {
      name: normalizedName,
      password: password.match(/.{4}/g).join("-"),
      createdAt,
      privileged,
    };
  };
  const listAppPasswords = async (did) => ({
    passwords: (await appsFor(did)).map(
      ({ value: { name, createdAt, privileged } }) => ({
        name,
        createdAt,
        privileged,
      }),
    ),
  });
  const revokeAppPassword = async (did, name) => {
    if (typeof name !== "string")
      throw new HttpError(
        400,
        "InvalidRequest",
        "App-password name is required",
      );
    const normalizedName = name.trim();
    await transaction(async () => {
      const app = (await appsFor(did)).find(
        ({ value }) => value.name === normalizedName,
      );
      if (!app) return;
      await del("apps", app.key);
      await revokeLegacyFamilies(db, did, "app-password-revoked", app.value.id);
    });
    return {};
  };
  const listSessions = async (did) =>
    (db.listWhereField
      ? await db.listWhereField("legacy:sessions", ["did"], did)
      : await list("sessions")
    )
      .map(({ value }) => value)
      .filter((family) => family.did === did && familyActive(family))
      .map(
        ({
          id,
          createdAt,
          expiresAt,
          lastRefreshedAt,
          appPasswordName,
          scope,
        }) => ({
          id,
          createdAt: new Date(createdAt * 1000).toISOString(),
          expiresAt: new Date(expiresAt * 1000).toISOString(),
          lastRefreshedAt: new Date(lastRefreshedAt * 1000).toISOString(),
          ...(appPasswordName ? { appPasswordName } : {}),
          scope,
        }),
      );
  const revokeSession = async (did, id) =>
    await transaction(async () => {
      const family = await get("sessions", id);
      if (!family || family.did !== did)
        throw new HttpError(404, "SessionNotFound", "Session not found");
      await invalidateLegacyFamily(db, family, "account-session-revoked");
    });
  // Migration-tracked families (incoming arrivals). These helpers never decide
  // whether an arrival may hold credentials and never open their own association:
  // the arrival feature calls them inside the one transaction that also records
  // the family against its arrival, so a family cannot persist untracked.
  const arrivalSessions = {
    /** Signs a first family for a bound-pending account. Persists nothing, so a
     * failed later step leaves no usable family and no token ever leaves. */
    async prepare({ did, pdsId }) {
      const account = await accounts.get(did);
      const pds = account?.pdsId === pdsId && (await resourceFor(account));
      if (!pds)
        throw new HttpError(
          403,
          "AccountUnavailable",
          "Account PDS is unavailable",
        );
      const timestamp = now();
      const family = {
        id: identifier(),
        did,
        pdsDid: pds.did,
        scope: LEGACY_SCOPES.access,
        currentJti: identifier(),
        createdAt: timestamp,
        lastRefreshedAt: timestamp,
        expiresAt: timestamp + REFRESH_SECONDS,
      };
      return {
        familyId: family.id,
        family,
        tokens: await tokensFor(family, family.currentJti, timestamp),
      };
    },
    /** Must run inside the caller's authority transaction. */
    async persist(prepared) {
      const family = { ...prepared.family };
      await transaction(async () => {
        if ((await accounts.get(family.did))?.status === "departed")
          throw new HttpError(
            403,
            "AccountUnavailable",
            "Account is unavailable",
          );
        await set("sessions", family.id, family);
        await set("refresh", family.currentJti, {
          familyId: family.id,
          did: family.did,
          expiresAt: family.expiresAt,
        });
      });
    },
    /** Must run inside the caller's authority transaction. */
    async revoke(familyIds, reason) {
      const rows = await db.getMany("legacy:sessions", familyIds);
      await invalidateLegacyFamilies(
        db,
        rows.map(({ value }) => value),
        reason,
      );
    },
    /** Signature, type, issuer and audience only, tolerating expiry: names the
     * family a genuine credential claims, so the caller can tell whether it is
     * tracked before any strict check. It authorizes nothing and writes nothing. */
    async readFamily(input, kind) {
      const payload = await parseToken(input, kind, { allowExpired: true });
      return { familyId: payload.sid, did: payload.sub };
    },
    /** Stateless token checks plus a live family, without any account-status
     * rule. Exact subject, PDS audience, type and main-access scope are required;
     * app-password scopes are never an arrival credential. */
    async readAccess(input) {
      const payload = await parseToken(input, "access");
      if (payload.exp <= now()) throw revoked();
      const family = await get("sessions", payload.sid);
      if (!familyActive(family)) throw revoked();
      if (
        family.did !== payload.sub ||
        family.pdsDid !== payload.aud ||
        family.scope !== payload.scope ||
        payload.scope !== LEGACY_SCOPES.access ||
        family.appPasswordId !== undefined
      )
        throw invalid();
      return { familyId: family.id, did: family.did, pdsDid: family.pdsDid };
    },
    /** Verifies an unexpired access token without granting session access. */
    async readConfirmationAccess(input) {
      const payload = await parseToken(input, "access");
      if (payload.exp <= now()) throw revoked();
      if (payload.scope !== LEGACY_SCOPES.access) throw invalid();
      return { familyId: payload.sid, did: payload.sub, pdsDid: payload.aud };
    },
    /** Re-reads one family under the caller's fence: refuses unless it is still
     * live, which covers logout and expiry that tracking metadata cannot see. */
    async assertLive(familyId) {
      if (!familyActive(await get("sessions", familyId))) throw revoked();
    },
    /** Verifies a refresh credential's signature, type, audience and shape only. */
    async readRefresh(input) {
      const payload = await parseToken(input, "refresh");
      return { familyId: payload.sid, did: payload.sub };
    },
    /** Replay and rotation follow the ordinary rules; `account` and `details`
     * replace the live-account check with the caller's pending-arrival checks. */
    async refresh(input, resolve) {
      return await refreshWith(input, resolve);
    },
  };
  return {
    arrivalSessions,
    setPassword,
    installInitialPassword,
    removePassword,
    hasPassword,
    verifyPassword,
    authenticate,
    assertPasswordCurrent,
    createSession,
    createAccountSession,
    refreshSession,
    deleteSession,
    verifyAccess,
    assertAccessCurrent,
    createAppPassword,
    listAppPasswords,
    revokeAppPassword,
    revokeAccount,
    listSessions,
    revokeSession,
    revokeAllSessions: revokeAccount,
  };
}

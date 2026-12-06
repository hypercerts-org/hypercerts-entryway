// The driver's only way to reach the sandbox (plan 013a §4, decisions D-1 and
// D-2d). Every request goes to a named role whose origin comes from the
// sandbox's access projection and is checked before the request. A request is
// sent once; the one exception is a DPoP nonce challenge, answered once inside
// the same request and recorded. Nothing here prints or stores a token, a
// password or a response body: the log holds fixed fields only.
import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { httpsOrigin } from "../atmosphere/project-incoming-access.mjs";
import { lifetimeClassOf } from "./helpers/departure-facts.mjs";

export class OriginNotVerifiedError extends Error {
  constructor() {
    super("request origin is not in the sandbox access projection");
    this.name = "OriginNotVerifiedError";
  }
}

export class ActivationRefusedError extends Error {
  constructor() {
    super(
      "activateAccount is not permitted for this account, origin and purpose",
    );
    this.name = "ActivationRefusedError";
  }
}

export class CredentialNotIssuedError extends Error {
  constructor() {
    // Fixed: a refusal body can echo request details.
    super("credential could not be issued");
    this.name = "CredentialNotIssuedError";
  }
}

export class ResponseTooLargeError extends Error {
  constructor() {
    super("response exceeds the size cap");
    this.name = "ResponseTooLargeError";
  }
}

/** Roles a request may name, each resolved to one origin of the projection. */
export function originsFromAccess(access) {
  const entries = [];
  try {
    const destinations = access.destinationUrls;
    if (!Array.isArray(destinations) || destinations.length < 1)
      throw new Error("destinations");
    // Every sandbox account is created on the first destination (pds1).
    const managed = httpsOrigin(destinations[0]);
    entries.push(
      ["entryway", httpsOrigin(access.entrywayUrl)],
      ["managed-pds", managed],
      ["retained-pds", managed],
      ["destination-pds", httpsOrigin(access.sourceUrl)],
      ["plc", httpsOrigin(access.plcUrl)],
      ["mailpit", httpsOrigin(access.mailpitUrl)],
    );
  } catch {
    throw new OriginNotVerifiedError();
  }
  return Object.freeze(Object.fromEntries(entries));
}

// activateAccount is sent only where a rule says so (decision D-2d). No call
// ever targets the retained source of a departed DID.
const ACTIVATION_RULES = Object.freeze({
  cutover: {
    roles: ["destination-pds"],
    accounts: ["A", "B", "W", "F4ii", "F4iii"],
    phases: ["build", "restored"],
  },
  "control-reactivation": {
    roles: ["managed-pds"],
    accounts: ["C"],
    phases: ["restored"],
  },
  "f7-build": {
    roles: ["managed-pds", "entryway", "destination-pds"],
    accounts: ["A"],
    phases: ["build"],
  },
});

const PHASES = Object.freeze(["build", "restored"]);
const SECOND_MS = 1000;

const base64url = (value) =>
  Buffer.from(
    typeof value === "string" ? value : JSON.stringify(value),
  ).toString("base64url");

/** A signer for the DPoP proofs of one grant, made with the grant's own key. */
export function createDpopSigner(privateJwk) {
  const key = createPrivateKey({ key: privateJwk, format: "jwk" });
  const publicJwk = Object.freeze({
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  });
  return Object.freeze({
    publicJwk,
    proof({ method, url, token, nonce, nowMs = Date.now() }) {
      const target = new URL(url);
      const header = base64url({
        typ: "dpop+jwt",
        alg: "ES256",
        jwk: publicJwk,
      });
      const payload = base64url({
        jti: randomUUID(),
        htm: method,
        htu: `${target.origin}${target.pathname}`,
        iat: Math.floor(nowMs / SECOND_MS),
        ...(nonce ? { nonce } : {}),
        ...(token
          ? { ath: createHash("sha256").update(token).digest("base64url") }
          : {}),
      });
      const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
        key,
        dsaEncoding: "ieee-p1363",
      }).toString("base64url");
      return `${header}.${payload}.${signature}`;
    },
  });
}

const isNonceChallenge = (response, body) =>
  [400, 401].includes(response.status) &&
  response.headers.has("dpop-nonce") &&
  (/use_dpop_nonce/.test(response.headers.get("www-authenticate") ?? "") ||
    body?.error === "use_dpop_nonce");

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

export function createTransport({
  fetchImpl = globalThis.fetch,
  access,
  origins: suppliedOrigins,
  clock,
  phase,
  timeoutMs = 30_000,
  maxBytes = 16 * 1024 * 1024,
}) {
  if (!PHASES.includes(phase)) throw new TypeError("unknown transport phase");
  const projected = originsFromAccess(access);
  const origins = suppliedOrigins ?? projected;
  for (const [role, origin] of Object.entries(origins))
    if (projected[role] !== origin) throw new OriginNotVerifiedError();
  const allowed = new Set(Object.values(projected));
  const nonces = new Map();
  const log = [];

  function permitActivation(url, role, purpose, account) {
    if (!url.pathname.endsWith(".activateAccount")) return;
    const rule = ACTIVATION_RULES[purpose];
    if (
      !rule ||
      !rule.roles.includes(role) ||
      !rule.accounts.includes(account) ||
      !rule.phases.includes(phase)
    )
      throw new ActivationRefusedError();
  }

  async function attempt(url, init) {
    try {
      const response = await fetchImpl(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > maxBytes) throw new ResponseTooLargeError();
      return { response, buffer };
    } catch {
      return null;
    }
  }

  /**
   * Sends one request. `auth` is null, `{ scheme: "Bearer", token }`,
   * `{ scheme: "DPoP", token, signer }` or `{ scheme: "DPoP-proof", signer }`
   * (a token request, which carries a proof and no access token).
   */
  async function request({
    role,
    path,
    query,
    method = "GET",
    headers = {},
    body,
    auth = null,
    purpose = "probe",
    cell = null,
    account = null,
    label = null,
  }) {
    if (typeof role !== "string" || !Object.hasOwn(origins, role))
      throw new OriginNotVerifiedError();
    const origin = origins[role];
    const url = new URL(path, origin);
    if (url.origin !== origin || !allowed.has(url.origin))
      throw new OriginNotVerifiedError();
    for (const [name, value] of Object.entries(query ?? {}))
      url.searchParams.set(name, String(value));
    permitActivation(url, role, purpose, account);
    const dpop = auth?.scheme === "DPoP" || auth?.scheme === "DPoP-proof";
    let nonceChallenge = dpop ? "no" : "not-applicable";
    let last = null;
    for (let attemptNumber = 1; attemptNumber <= 2; attemptNumber += 1) {
      const requestHeaders = { ...headers };
      if (auth?.scheme === "Bearer")
        requestHeaders.authorization = `Bearer ${auth.token}`;
      if (auth?.scheme === "DPoP") {
        requestHeaders.authorization = `DPoP ${auth.token}`;
      }
      if (dpop)
        requestHeaders.dpop = auth.signer.proof({
          method,
          url: url.href,
          token: auth.scheme === "DPoP" ? auth.token : undefined,
          nonce: nonces.get(origin),
          nowMs: clock.now(),
        });
      const done = await attempt(url, {
        method,
        headers: requestHeaders,
        ...(body === undefined ? {} : { body }),
      });
      const text = done ? done.buffer.toString("utf8") : null;
      const contentType = done?.response.headers.get("content-type") ?? null;
      const parsed =
        done && /json/.test(contentType ?? "") ? parseJson(text) : null;
      log.push({
        seq: log.length + 1,
        cell,
        purpose,
        role,
        nsid: label ?? url.pathname.replace(/^\/xrpc\//, ""),
        method,
        status: done ? done.response.status : null,
        attempt: attemptNumber,
        account,
        timeMs: clock.now(),
      });
      last = { done, text, contentType, parsed };
      if (dpop && done?.response.headers.has("dpop-nonce"))
        nonces.set(origin, done.response.headers.get("dpop-nonce"));
      if (
        attemptNumber === 1 &&
        dpop &&
        done &&
        isNonceChallenge(done.response, parsed)
      ) {
        nonceChallenge = "yes";
        continue;
      }
      break;
    }
    const { done, text, contentType, parsed } = last;
    if (!done)
      return {
        status: null,
        body: null,
        text: null,
        bytes: null,
        contentType: null,
        headers: {},
        nonceChallenge,
        networkError: true,
      };
    const status = done.response.status;
    return {
      status,
      body: parsed,
      text: status >= 300 ? text : null,
      bytes: status < 300 ? done.buffer : null,
      contentType,
      headers: { retryAfter: done.response.headers.get("retry-after") },
      nonceChallenge,
      networkError: false,
    };
  }

  /** An XRPC call (`nsid`) or a plain path on a role's origin. */
  function send({ nsid, path, json, bytes, contentType, ...rest }) {
    const headers = { ...rest.headers };
    let body;
    if (json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(json);
    } else if (bytes !== undefined) {
      headers["content-type"] = contentType;
      body = bytes;
    }
    return request({
      ...rest,
      path: nsid ? `/xrpc/${nsid}` : path,
      label: nsid ?? path,
      headers,
      body,
      method: rest.method ?? (body === undefined ? "GET" : "POST"),
    });
  }

  return Object.freeze({
    origins,
    send,
    request,
    log,
    phase,
  });
}

/**
 * Issues a legacy session (access and refresh JWT) with a password, at a role.
 * Throws `CredentialNotIssuedError` with a fixed message on any failure.
 */
export async function issueSession({
  transport,
  role,
  identifier,
  password,
  account,
  purpose = "issuance",
  cell = null,
}) {
  const result = await transport.send({
    role,
    nsid: "com.atproto.server.createSession",
    json: { identifier, password },
    purpose,
    account,
    cell,
  });
  if (
    result.status !== 200 ||
    typeof result.body?.accessJwt !== "string" ||
    typeof result.body?.refreshJwt !== "string"
  )
    throw new CredentialNotIssuedError();
  return {
    accessJwt: result.body.accessJwt,
    refreshJwt: result.body.refreshJwt,
  };
}

const bearer = (token) => ({ scheme: "Bearer", token });
export { bearer };

/**
 * A grant's access credential, refreshed from its refresh token when it is
 * missing or inside its last two minutes. The stored grant is never mutated: a
 * rotated refresh token lives in this holder only, so a re-restore of the
 * bundle can issue again.
 */
export function createGrantHolder({
  transport,
  grant,
  clock,
  account = null,
  purpose = "issuance",
}) {
  const signer = createDpopSigner(grant.dpopJwk);
  let refreshToken = grant.refreshToken;
  let tokenPath = null;
  let current = null;
  let granted = null;

  async function discoverTokenEndpoint() {
    if (tokenPath) return;
    if (new URL(grant.issuer).origin !== transport.origins.entryway)
      throw new CredentialNotIssuedError();
    const metadata = await transport.send({
      role: "entryway",
      path: "/.well-known/oauth-authorization-server",
      purpose: "issuance",
      account,
    });
    let endpoint;
    try {
      endpoint = new URL(metadata.body?.token_endpoint);
    } catch {
      throw new CredentialNotIssuedError();
    }
    if (
      metadata.status !== 200 ||
      endpoint.origin !== transport.origins.entryway
    )
      throw new CredentialNotIssuedError();
    tokenPath = endpoint.pathname;
  }

  function refreshForm() {
    return new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: grant.clientId,
    }).toString();
  }

  const tokenRequest = (fields) =>
    transport.send({
      role: "entryway",
      path: tokenPath,
      method: "POST",
      bytes: refreshForm(),
      contentType: "application/x-www-form-urlencoded",
      auth: { scheme: "DPoP-proof", signer },
      account,
      ...fields,
    });

  function adopt(result) {
    const body = result.body;
    if (
      result.status !== 200 ||
      typeof body?.access_token !== "string" ||
      typeof body?.refresh_token !== "string"
    )
      throw new CredentialNotIssuedError();
    refreshToken = body.refresh_token;
    granted = typeof body.scope === "string" ? body.scope : null;
    current = { scheme: "DPoP", token: body.access_token, signer };
    return current;
  }

  async function issue() {
    await discoverTokenEndpoint();
    return adopt(await tokenRequest({ purpose }));
  }

  return {
    /** The held credential, or a freshly issued one when it is not comfortably valid. */
    async credential({ force = false } = {}) {
      if (
        !force &&
        current &&
        lifetimeClassOf(current.token, clock.now()) === "over-2m"
      )
        return current;
      return issue();
    },
    /** The scope the server granted with the last issued credential. */
    scope: () => granted,
    /** The credential held now, without issuing (the lifetime class of a row). */
    held: () => current,
    /**
     * The grant as it stands now: the stored fields with the latest rotated
     * refresh token. The build writes this into the sidecar, so the restored
     * legs present a refresh token the server still honours.
     */
    exportGrant: () => ({ ...grant, refreshToken }),
    /**
     * Presents the held refresh token at the token endpoint as a probe request
     * (the F5 refresh cell) and returns the transport result. Success rotates
     * the token, as any refresh does.
     */
    async refreshAsProbe({ cell }) {
      await discoverTokenEndpoint();
      const result = await tokenRequest({ purpose: "probe", cell });
      if (result.status === 200) {
        try {
          adopt(result);
        } catch {
          // An unreadable success is still the cell's answer; nothing is kept.
        }
      }
      return result;
    },
    signer,
  };
}

export function createRealClock() {
  return {
    now: () => Date.now(),
    async sleepUntil(ms) {
      const wait = ms - Date.now();
      if (wait > 0) await delay(wait);
    },
  };
}

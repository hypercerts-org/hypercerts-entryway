import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  SignJWT,
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  importJWK,
} from "jose";
import { proof } from "../browser/support/dpop-session.mjs";
import { applicationIssuer as issuer } from "./application-fixture.mjs";
import { otpIn } from "./protocol-world.mjs";

/** A new ES256 private key as a JWK, with a key ID when one is given. */
export async function newKey(kid) {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  return {
    ...(await exportJWK(privateKey)),
    alg: "ES256",
    ...(kid ? { kid } : {}),
  };
}
export const publicKey = ({ d, ...jwk }) => jwk;

const formBody = (values) =>
  new URLSearchParams(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ).toString();
const hidden = (html, name) =>
  html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
/** The value of `name` in `options` when it is set, even to `undefined`. */
const option = (options, name, fallback) =>
  name in options ? options[name] : fallback;

/**
 * A browser of the application: a cookie jar over the real pages. Nothing is
 * read from them but the hidden values of a form.
 */
export function createBrowser(world) {
  const cookies = new Map();
  const send = async (path, form) => {
    const response = await world.request(path, {
      method: form ? "POST" : "GET",
      headers: {
        "user-agent": "protocol-contract-browser",
        ...(cookies.size
          ? {
              cookie: [...cookies]
                .map(([name, value]) => `${name}=${value}`)
                .join("; "),
            }
          : {}),
        ...(form
          ? {
              origin: issuer,
              "content-type": "application/x-www-form-urlencoded",
            }
          : {}),
      },
      body: form ? formBody(form) : undefined,
    });
    for (const header of response.headers["set-cookie"] ?? []) {
      const pair = header.split(";")[0];
      const at = pair.indexOf("=");
      cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  };

  const openConsent = async (clientId, requestUri) => {
    let page = await send(
      `/oauth/authorize?${new URLSearchParams({ client_id: clientId, request_uri: requestUri })}`,
    );
    if (page.text.includes('action="/auth/remembered-login"')) {
      const chosen = await send("/auth/remembered-login", {
        flow: hidden(page.text, "flow"),
        csrf: hidden(page.text, "csrf"),
        did: hidden(page.text, "did"),
      });
      assert.equal(chosen.status, 303);
      const next = new URL(chosen.headers.location, issuer);
      if (next.origin !== new URL(issuer).origin) return { redirect: next };
      if (next.pathname !== "/oauth/authorize") return { redirect: next };
      page = await send(`${next.pathname}${next.search}`);
    }
    assert.ok(page.text.includes('action="/auth/consent"'), "no consent page");
    const form = {
      flow: hidden(page.text, "flow"),
      csrf: hidden(page.text, "csrf"),
      did: hidden(page.text, "did"),
    };
    assert.ok(form.flow && form.csrf && form.did, "no consent page");
    return { page, form };
  };

  return {
    send,
    /** Signs in by the emailed code; the browser is then remembered. */
    async signIn(email) {
      const page = await send("/login");
      const form = {
        flow: hidden(page.text, "flow"),
        csrf: hidden(page.text, "csrf"),
      };
      const since = world.mails.length;
      assert.equal((await send("/auth/email", { ...form, email })).status, 200);
      const otp = otpIn(await world.mailAfter(since, email));
      assert.equal((await send("/auth/verify", { ...form, otp })).status, 303);
    },
    /** Opens the consent page and returns its HTML, hidden fields, and submitter. */
    async consentPage(clientId, requestUri) {
      const opened = await openConsent(clientId, requestUri);
      assert.ok(opened.page, "expected consent page, got redirect");
      return {
        page: opened.page,
        form: opened.form,
        submit: (fields) =>
          send("/auth/consent", { ...opened.form, ...fields }),
      };
    },
    /**
     * Approves the pushed request on its consent page; returns the callback.
     * A remembered browser first sees the account chooser; choosing the
     * account either continues to consent or, for a client that already holds
     * the scope, returns straight to the client.
     */
    async approve(clientId, requestUri, options = {}) {
      const opened = await openConsent(clientId, requestUri);
      if (opened.redirect) return opened.redirect;
      const response = await send("/auth/consent", {
        ...opened.form,
        decision: "approve",
        ...(options.acknowledge === "acknowledged"
          ? { acknowledge: "acknowledged" }
          : {}),
      });
      assert.equal(response.status, 303);
      return new URL(response.headers.location);
    },
  };
}

const assertionType = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/**
 * An OAuth client of the application: one DPoP key and the latest nonce the
 * server gave. With `assertionKey` it authenticates with `private_key_jwt`.
 * Requests return `{ status, headers, body }`; `options` of a token request
 * replace what it would send (`dpop`, `key`, `nonce`, `clientId`,
 * `redirectUri`, `codeVerifier`, `assertion`, `assertionKey`).
 */
export async function createOAuthClient(
  world,
  { clientId, redirectUri, scope = "atproto", assertionKey },
) {
  const dpopKey = await newKey();
  let latestNonce;

  /** A proof for one request; `nonce: null` leaves the nonce out. */
  const dpop = (
    url,
    method,
    { key = dpopKey, nonce = latestNonce, token, claims } = {},
  ) => proof(key, url, method, nonce, token, claims);
  const assertion = async (key) =>
    new SignJWT({
      iss: clientId,
      sub: clientId,
      aud: issuer,
      jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    })
      .setProtectedHeader({ alg: "ES256", kid: key.kid, typ: "JWT" })
      .sign(await importJWK(key, "ES256"));
  const assertionFields = async (options) => {
    const key = option(options, "assertionKey", assertionKey);
    const signed = option(options, "assertion", undefined);
    if (!key && signed === undefined) return {};
    return {
      client_assertion_type: assertionType,
      client_assertion: signed ?? (await assertion(key)),
    };
  };

  const submit = async (path, values, options = {}) => {
    const response = await world.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop:
          options.dpop ??
          (await dpop(`${issuer}${path}`, "POST", {
            key: options.key,
            nonce: options.nonce,
          })),
      },
      body: formBody({ ...values, ...(await assertionFields(options)) }),
    });
    latestNonce = response.headers["dpop-nonce"] ?? latestNonce;
    return {
      status: response.status,
      headers: response.headers,
      body: response.text ? JSON.parse(response.text) : undefined,
    };
  };

  /** Pushes an authorization request; `overrides` replace its fields. */
  const push = async (overrides = {}, { retryNonce = true } = {}) => {
    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(8).toString("hex");
    const values = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      dpop_jkt: await calculateJwkThumbprint(publicKey(dpopKey)),
      ...overrides,
    };
    // The first request of a client learns the server's nonce.
    let response = await submit("/oauth/par", values);
    if (retryNonce && response.body?.error === "use_dpop_nonce")
      response = await submit("/oauth/par", values);
    return { ...response, verifier, state };
  };

  const authorize = async (browser, overrides, approveOptions) => {
    const pushed = await push(overrides);
    assert.equal(pushed.status, 201, JSON.stringify(pushed.body));
    const callback = await browser.approve(
      clientId,
      pushed.body.request_uri,
      approveOptions,
    );
    assert.equal(callback.searchParams.get("iss"), issuer);
    assert.equal(callback.searchParams.get("state"), pushed.state);
    return {
      code: callback.searchParams.get("code"),
      verifier: pushed.verifier,
    };
  };

  const exchange = ({ code, verifier }, options = {}) =>
    submit(
      "/oauth/token",
      {
        grant_type: "authorization_code",
        client_id: option(options, "clientId", clientId),
        code,
        redirect_uri: option(options, "redirectUri", redirectUri),
        code_verifier: option(options, "codeVerifier", verifier),
      },
      options,
    );

  const refresh = (refreshToken, options = {}) =>
    submit(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        client_id: option(options, "clientId", clientId),
        refresh_token: refreshToken,
      },
      options,
    );

  /** Authorizes and exchanges the code; returns the token answer. */
  const signedIn = async (browser, overrides, approveOptions) => {
    const tokens = await exchange(
      await authorize(browser, overrides, approveOptions),
    );
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    return tokens.body;
  };

  /** A GET of an XRPC method with a token; `scheme` and `options` can differ. */
  const resource = async (nsid, token, options = {}) => {
    const path = `/xrpc/${nsid}`;
    const response = await world.request(path, {
      headers: {
        authorization: `${option(options, "scheme", "DPoP")} ${token}`,
        // `dpop: null` sends the token with no proof.
        ...(options.dpop === null
          ? {}
          : {
              dpop:
                options.dpop ??
                (await dpop(`${issuer}${path}`, "GET", {
                  key: options.key,
                  token,
                  nonce: options.nonce,
                  claims: options.claims,
                })),
            }),
      },
    });
    latestNonce = response.headers["dpop-nonce"] ?? latestNonce;
    return {
      status: response.status,
      headers: response.headers,
      body: response.text ? JSON.parse(response.text) : undefined,
    };
  };

  return {
    dpopKey,
    nonce: () => latestNonce,
    dpop,
    assertion,
    push,
    authorize,
    exchange,
    refresh,
    signedIn,
    resource,
  };
}

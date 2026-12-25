import assert from "node:assert/strict";
import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { cidForCbor } from "@atproto/common";
import { parseDidKey } from "@atproto/crypto";
import { getDidKeyFromMultibase } from "@atproto/identity";
import {
  NodeOAuthClient,
  atprotoLoopbackClientMetadata,
  buildAtprotoLoopbackClientId,
} from "@atproto/oauth-client-node";
import {
  def,
  ensureV3Commit,
  MemoryBlockstore,
  readCarWithRoot,
  verifyCommitSig,
  verifyRepoCar,
} from "@atproto/repo";
import * as plc from "@did-plc/lib";
import { httpsOrigin } from "../../atmosphere/project-incoming-access.mjs";
import { call, errorName } from "./incoming-journey.mjs";
import { waitForMailpitCode } from "./mailpit.mjs";
import { repoStatus, responseBody } from "./outgoing-source.mjs";

export async function strictGet(origin, path) {
  const response = await fetch(new URL(path, origin), {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  return response.json();
}

export function plcReader(directory, did) {
  assert.match(did, /^did:plc:[a-z2-7]{24}$/);
  return (suffix = "") => strictGet(directory, `/${did}${suffix}`);
}

const pdsService = (origin) => ({
  atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: origin },
});

function key(value) {
  assert.equal(typeof value, "string");
  parseDidKey(value);
  return value;
}

export function assertPlcDocument(
  document,
  did,
  expected,
  { retiredKeys = [] } = {},
) {
  assert.equal(document.id, did);
  assert.deepEqual(document.alsoKnownAs, expected.alsoKnownAs);
  const localId = (id) =>
    id.startsWith(did + "#") ? id.slice(did.length) : id;
  const services = document.service.filter(
    ({ id }) => localId(id) === "#atproto_pds",
  );
  assert.equal(services.length, 1);
  assert.equal(services[0].type, "AtprotoPersonalDataServer");
  assert.equal(
    httpsOrigin(services[0].serviceEndpoint),
    httpsOrigin(expected.services.atproto_pds.endpoint),
  );
  const signing = document.verificationMethod.filter(
    ({ id }) => localId(id) === "#atproto",
  );
  assert.equal(signing.length, 1);
  assert.equal(signing[0].controller, did);
  assert.equal(
    getDidKeyFromMultibase(signing[0]),
    expected.verificationMethods.atproto,
  );
  const kem = document.verificationMethod.filter(
    ({ id }) => localId(id) === "#atproto_kem",
  );
  if (expected.verificationMethods.atproto_kem === undefined) {
    assert.equal(kem.length, 0);
  } else {
    assert.equal(kem.length, 1);
    assert.equal(kem[0].controller, did);
    assert.equal(
      getDidKeyFromMultibase(kem[0]),
      expected.verificationMethods.atproto_kem,
    );
  }
  if (document.rotationKeys !== undefined) {
    assert.deepEqual(document.rotationKeys, expected.rotationKeys);
  }
  if (retiredKeys.length > 0) {
    const retired = new Set(retiredKeys);
    for (const method of document.verificationMethod) {
      assert.ok(
        !retired.has(getDidKeyFromMultibase(method)),
        "published DID document must not retain any former managed key",
      );
    }
    if (Array.isArray(document.rotationKeys)) {
      for (const rotationKey of document.rotationKeys) {
        assert.ok(
          !retired.has(rotationKey),
          "published DID document must not retain any former rotation key",
        );
      }
    }
  }
}

function operationSettings(operation) {
  const { rotationKeys, services, alsoKnownAs, verificationMethods } =
    operation;
  return { rotationKeys, services, alsoKnownAs, verificationMethods };
}

export async function sourceHead(read, { did, handle, source, config }) {
  const [document, operation, audit] = await Promise.all([
    read(),
    read("/log/last"),
    read("/log/audit"),
  ]);
  assert.equal(operation.type, "plc_operation");
  assert.equal(operation.prev, null);
  assert.equal(await plc.didForCreateOp(operation), did);
  assert.deepEqual(operation.alsoKnownAs, [`at://${handle}`]);
  assert.deepEqual(operation.services, pdsService(source));
  const rotationKeys = [
    key(config.plcRecoveryKeyDid),
    key(config.plcRotationKeyDid),
  ];
  assert.deepEqual(operation.rotationKeys, rotationKeys);
  const repoKey = key(operation.verificationMethods.atproto);
  const kemKey =
    operation.verificationMethods.atproto_kem === undefined
      ? null
      : key(operation.verificationMethods.atproto_kem);
  assert.deepEqual(operation.verificationMethods, {
    atproto: repoKey,
    ...(kemKey === null ? {} : { atproto_kem: kemKey }),
  });
  const uniqueKeys = [
    ...rotationKeys,
    repoKey,
    ...(kemKey === null ? [] : [kemKey]),
  ];
  assert.equal(new Set(uniqueKeys).size, uniqueKeys.length);
  await plc.assureValidSig(rotationKeys, operation);
  const cid = String(await cidForCbor(operation));
  assertDepartureAudit(audit, did, [{ cid, operation }]);
  assertPlcDocument(document, did, operation);
  return { cid, operation, kemKey };
}

export function assertDepartureAudit(audit, did, history) {
  assert.deepEqual(
    audit.map(({ cid, operation, nullified, did: subject }) => ({
      cid,
      operation,
      nullified,
      subject,
    })),
    history.map(({ cid, operation }) => ({
      cid,
      operation,
      nullified: false,
      subject: did,
    })),
  );
}

function formerKemKey(initial) {
  const opKem = initial.operation.verificationMethods?.atproto_kem;
  if (initial.kemKey != null && opKem !== undefined)
    assert.equal(initial.kemKey, opKem);
  const raw = initial.kemKey ?? opKem ?? null;
  return raw === null ? null : key(raw);
}

export function moveSettings(
  initial,
  recommendation,
  {
    destination,
    handle,
    destinationRotationKey,
    selected,
    cooperativeSettlement = false,
  },
) {
  const [operatorOffline, formerHot] = initial.operation.rotationKeys;
  const formerRepo = key(initial.operation.verificationMethods.atproto);
  const formerKem = formerKemKey(initial);
  const repoKey = key(recommendation.verificationMethods.atproto);
  const kemKey =
    recommendation.verificationMethods.atproto_kem === undefined
      ? null
      : key(recommendation.verificationMethods.atproto_kem);
  assert.deepEqual(recommendation, {
    verificationMethods: {
      atproto: repoKey,
      ...(kemKey === null ? {} : { atproto_kem: kemKey }),
    },
    rotationKeys: [key(destinationRotationKey)],
    services: pdsService(destination),
    alsoKnownAs: [`at://${handle}`],
  });
  const rotationKeys = cooperativeSettlement
    ? [key(selected[0]), destinationRotationKey]
    : [key(selected[0]), operatorOffline, destinationRotationKey];
  // The fresh generated key leads and every active or retired key role is
  // distinct. Under cooperative settlement both formerHot and operatorOffline
  // leave so B1/B2 settlement qualifies; otherwise only formerHot leaves.
  const distinctKeys = [
    ...rotationKeys,
    ...(cooperativeSettlement ? [operatorOffline] : []),
    formerHot,
    repoKey,
    formerRepo,
    ...(kemKey === null ? [] : [kemKey]),
    ...(formerKem === null ? [] : [formerKem]),
  ];
  assert.equal(new Set(distinctKeys).size, distinctKeys.length);
  assert.deepEqual(selected, rotationKeys);
  return { ...recommendation, rotationKeys };
}

export async function assertSuccessor({
  initial,
  expected,
  operation,
  audit,
  did,
  document,
  cooperativeSettlement = false,
}) {
  assert.deepEqual(
    Object.keys(operation).sort((a, b) => Number(a > b) - Number(a < b)),
    [
      "alsoKnownAs",
      "prev",
      "rotationKeys",
      "services",
      "sig",
      "type",
      "verificationMethods",
    ],
  );
  assert.equal(operation.type, "plc_operation");
  assert.equal(operation.prev, initial.cid);
  assert.deepEqual(operationSettings(operation), expected);
  const [operatorOffline, formerHot] = initial.operation.rotationKeys;
  const formerVerificationKeys = Object.values(
    initial.operation.verificationMethods ?? {},
  );
  const formerKem = formerKemKey(initial);
  const retiredVerificationKeys = new Set([
    ...initial.operation.rotationKeys,
    ...formerVerificationKeys,
    ...(formerKem === null ? [] : [formerKem]),
  ]);
  const retiredRotationKeys = new Set([
    ...(cooperativeSettlement ? [operatorOffline] : []),
    formerHot,
    ...formerVerificationKeys,
    ...(formerKem === null ? [] : [formerKem]),
  ]);
  for (const verificationKey of Object.values(operation.verificationMethods)) {
    assert.ok(
      !retiredVerificationKeys.has(verificationKey),
      "successor operation verificationMethods must not retain any former managed key",
    );
  }
  for (const rotationKey of operation.rotationKeys) {
    assert.ok(
      !retiredRotationKeys.has(rotationKey),
      "successor operation rotationKeys must not retain any retired managed key",
    );
  }
  // The expected signer is the former host's hot key, not merely any key on
  // the old head (which also contains the operator-held offline key).
  await plc.assureValidSig([initial.operation.rotationKeys[1]], operation);
  const cid = String(await cidForCbor(operation));
  assertDepartureAudit(audit, did, [initial, { cid, operation }]);
  assertPlcDocument(document, did, expected, {
    retiredKeys: [...retiredVerificationKeys],
  });
}

export async function verifiedRepo(origin, did, inventory, signingKey, token) {
  const { content, status } = await call(origin, "com.atproto.sync.getRepo", {
    params: { did },
    token,
  });
  assert.equal(status, 200);
  const verified = await verifyRepoCar(content, did);
  assert.deepEqual(
    verified.creates
      .map(
        ({ collection, rkey, cid }) =>
          `at://${did}/${collection}/${rkey} ${cid}`,
      )
      .sort(),
    inventory.records.map(({ uri, cid }) => `${uri} ${cid}`).sort(),
  );
  const car = await readCarWithRoot(content);
  const commit = ensureV3Commit(
    await new MemoryBlockstore(car.blocks).readObj(
      car.root,
      def.versionedCommit,
    ),
  );
  assert.equal(commit.did, did);
  assert.ok(await verifyCommitSig(commit, signingKey));
  return String(car.root);
}

export async function checkPausedImport(
  origin,
  did,
  inventory,
  token,
  initialCommit,
  sourceKey,
  { expectedImportedBlobs = inventory.blobs.length } = {},
) {
  assert.equal(await repoStatus(origin, did), "deactivated");
  const missing = responseBody(
    await call(origin, "com.atproto.repo.listMissingBlobs", {
      token,
      params: { limit: 100 },
    }),
  );
  const status = responseBody(
    await call(origin, "com.atproto.server.checkAccountStatus", { token }),
  );
  assertPausedInventory({
    status,
    missing,
    inventory,
    initialCommit,
    expectedImportedBlobs,
  });
  // The pinned stock import retains the signed source commit. Authenticated
  // self reads can export both the CAR and the blob while paused.
  assert.equal(
    await verifiedRepo(origin, did, inventory, sourceKey, token),
    initialCommit,
  );
  for (const { cid, bytes } of inventory.blobs) {
    const blob = await call(origin, "com.atproto.sync.getBlob", {
      token,
      params: { did, cid },
    });
    assert.equal(blob.status, 200);
    assert.deepEqual(blob.content, bytes);
  }
}

export function assertSpacesInventoryEqual(actual, expected) {
  assert.deepEqual(
    actual.authoritySpaces.map((s) => s.space),
    expected.authoritySpaces.map((s) => s.space),
  );
  assert.deepEqual(
    actual.memberSpaces.map((s) => s.space),
    expected.memberSpaces.map((s) => s.space),
  );
  const pubCids = new Set(actual.publicBlobCids ?? []);
  for (let i = 0; i < expected.spaces.length; i += 1) {
    const exp = expected.spaces[i];
    const act = actual.spaces[i];
    assert.equal(act.space, exp.space);
    assert.equal(act.isAuthority, exp.isAuthority);
    if (exp.isAuthority) {
      assert.deepEqual(act.meta, exp.meta);
      assert.deepEqual(act.members, exp.members);
    }
    assert.deepEqual(act.records, exp.records);
    assert.equal(act.blobs.length, exp.blobs.length);
    for (let j = 0; j < exp.blobs.length; j += 1) {
      assert.equal(act.blobs[j].cid, exp.blobs[j].cid);
      assert.deepEqual(act.blobs[j].bytes, exp.blobs[j].bytes);
      assert.equal(
        pubCids.has(act.blobs[j].cid),
        false,
        "Space-only blob must not be listed in public sync.listBlobs",
      );
    }
  }
}

export function assertPausedInventory({
  status,
  missing,
  inventory,
  initialCommit,
  expectedImportedBlobs = inventory.blobs.length,
}) {
  assert.ok(status.activated === false && status.repoCommit === initialCommit);
  assert.equal(status.indexedRecords, inventory.records.length);
  assert.equal(status.expectedBlobs, inventory.blobs.length);
  assert.equal(status.importedBlobs, expectedImportedBlobs);
  assert.deepEqual(missing, { blobs: [] });
}

export function isAuthRefusal(status, name) {
  return (
    [400, 401, 403].includes(status) &&
    [
      "AccountDeactivated",
      "AccountUnavailable",
      "AuthRequired",
      "AuthenticationRequired",
      "ExpiredToken",
      "Forbidden",
      "InvalidToken",
    ].includes(name)
  );
}

export function isDepartedPasswordLoginRefusal(status, name) {
  return status === 401 && name === "AuthenticationRequired";
}

export function isDepartedRefreshRefusal(status, name) {
  return status === 400 && name === "ExpiredToken";
}

export function isDepartedLegacyAccessRefusal(status, name) {
  return (
    (status === 401 && name === "InvalidToken") ||
    (status === 403 && name === "AccountUnavailable")
  );
}

export function isDpopNonceChallenge(response) {
  const status = response?.status;
  const nonce = response?.headers?.get?.("dpop-nonce");
  const wwwAuthenticate = response?.headers?.get?.("www-authenticate") ?? "";
  return (
    [400, 401].includes(status) &&
    Boolean(nonce) &&
    (/\buse_dpop_nonce\b/i.test(wwwAuthenticate) ||
      errorName(response) === "use_dpop_nonce")
  );
}

export function isRevokedOAuthRefusal(response) {
  if (isDpopNonceChallenge(response)) return false;
  const wwwAuthenticate = response?.headers?.get?.("www-authenticate") ?? "";
  // Entryway answers a revoked DPoP token as a stock PDS does: the OAuth name
  // and a DPoP challenge naming the same error.
  return (
    response?.status === 401 &&
    errorName(response) === "invalid_token" &&
    /^DPoP\b/.test(wwwAuthenticate) &&
    /\berror="invalid_token"/.test(wwwAuthenticate)
  );
}

export function isDepartedDeletionRefusal(status, name) {
  return (
    (status === 400 && name === "InvalidToken") ||
    (status === 404 && name === "AccountNotFound") ||
    (status === 401 && name === "AuthenticationRequired")
  );
}

// Formats a bounded, lowercase, secret-free failure token for runner stdout.
export function formatFailureSummary(error) {
  const name = String(error?.name ?? "error")
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  const code =
    typeof error?.code === "string"
      ? error.code
          .toLowerCase()
          .replaceAll(/[^a-z0-9_-]+/g, "-")
          .replaceAll(/^-+|-+$/g, "")
      : "";
  const rawMessage = String(error?.message ?? "")
    .split(/\r?\n/, 1)[0]
    .replaceAll(
      /[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/g,
      "redacted-jwt",
    )
    .replaceAll(/\b[a-f0-9]{32,}\b/gi, "redacted-hex")
    .replaceAll(/password\s*[=:]\s*\S+/gi, "password=redacted")
    .toLowerCase()
    .replaceAll(/[^a-z0-9 =_.:/-]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const parts = [name || "error"];
  if (code) parts.push(`code=${code}`);
  if (rawMessage) parts.push(`msg=${rawMessage}`);
  return parts.join(" ").slice(0, 160);
}

export function jwtExp(token) {
  const parts = String(token).split(".");
  assert.equal(parts.length, 3, "expected a compact JWT");
  const payload = JSON.parse(
    Buffer.from(parts[1], "base64url").toString("utf8"),
  );
  assert.ok(Number.isInteger(payload.exp), "JWT must carry an integer exp");
  return payload.exp;
}

const base64url = (value) =>
  Buffer.from(
    typeof value === "string" ? value : JSON.stringify(value),
  ).toString("base64url");

// The OAuth client picks its DPoP key from the server's advertised algorithms;
// @atproto/oauth-client 0.8 prefers ES256K.
const dpopAlgByCurve = Object.freeze({ "P-256": "ES256", secp256k1: "ES256K" });

// Signs ES256 or ES256K DPoP proofs with the test-owned OAuth session's
// private key.
export function createDpopSigner(privateJwk) {
  const alg = dpopAlgByCurve[privateJwk?.crv];
  assert.ok(
    privateJwk?.kty === "EC" &&
      Object.hasOwn(dpopAlgByCurve, privateJwk.crv) &&
      typeof privateJwk.d === "string",
    "DPoP signer requires a private P-256 or secp256k1 EC JWK",
  );
  const signingKey = createPrivateKey({ key: privateJwk, format: "jwk" });
  const publicJwk = Object.freeze({
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  });
  return Object.freeze({
    publicJwk,
    proof({ method, url, accessToken, nonce, nowMs = Date.now() }) {
      const target = new URL(url);
      const header = base64url({
        typ: "dpop+jwt",
        alg,
        jwk: publicJwk,
      });
      const payload = base64url({
        jti: randomUUID(),
        htm: method,
        htu: `${target.origin}${target.pathname}`,
        iat: Math.floor(nowMs / 1000),
        ...(nonce ? { nonce } : {}),
        ...(accessToken
          ? {
              ath: createHash("sha256").update(accessToken).digest("base64url"),
            }
          : {}),
      });
      const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
        key: signingKey,
        dsaEncoding: "ieee-p1363",
      }).toString("base64url");
      return `${header}.${payload}.${signature}`;
    },
  });
}

// Calls an XRPC endpoint using a DPoP-bound access token and its bound private
// JWK, retrying once on a `use_dpop_nonce` challenge.
export async function callWithDpop({
  origin,
  nsid,
  method = "GET",
  accessToken,
  dpopJwk,
  params,
  body,
  nonces = new Map(),
  fetchImpl = globalThis.fetch,
}) {
  const signer = createDpopSigner(dpopJwk);
  const url = new URL(`/xrpc/${nsid}`, origin);
  for (const [paramName, value] of Object.entries(params ?? {}))
    url.searchParams.set(paramName, String(value));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const dpop = signer.proof({
      method,
      url: url.href,
      accessToken,
      nonce: nonces.get(origin),
    });
    const response = await fetchImpl(url, {
      method,
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const content = Buffer.from(await response.arrayBuffer());
    const nextNonce = response.headers.get("dpop-nonce");
    if (nextNonce) nonces.set(origin, nextNonce);
    const result = {
      status: response.status,
      content,
      headers: response.headers,
    };
    if (attempt === 0 && isDpopNonceChallenge(result)) continue;
    return result;
  }
  throw new Error("DPoP nonce negotiation failed");
}

const loopbackRedirectUri = "http://127.0.0.1/";

// Establishes a real test-owned DPoP-bound OAuth session through Entryway's
// loopback client flow so the test holds the bound private JWK directly.
export async function acquireLoopbackOAuthSession({
  page,
  issuer,
  plcUrl,
  mailpitUrl,
  identity,
  scope = "atproto",
  excludeMailIds = [],
  fetchImpl = globalThis.fetch,
  callbackTimeoutMs = 60_000,
}) {
  const clientId = buildAtprotoLoopbackClientId({
    scope,
    redirect_uris: [loopbackRedirectUri],
  });
  const clientMetadata = atprotoLoopbackClientMetadata(clientId);
  const state = new Map();
  const sessions = new Map();
  const mapStore = (map) => ({
    async get(k) {
      return map.get(k);
    },
    async set(k, value) {
      map.set(k, value);
    },
    async del(k) {
      map.delete(k);
    },
  });
  const client = new NodeOAuthClient({
    clientMetadata,
    stateStore: mapStore(state),
    sessionStore: mapStore(sessions),
    handleResolver: {
      async resolve() {
        return null;
      },
    },
    plcDirectoryUrl: plcUrl,
    fetch: fetchImpl,
    allowHttp: false,
  });
  let resolveCallback;
  let rejectCallback;
  const callback = new Promise((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  callback.catch(() => {});
  const timer = setTimeout(
    () => rejectCallback(new Error("Loopback OAuth probe callback timed out")),
    callbackTimeoutMs,
  );
  const loopbackPattern = `${loopbackRedirectUri}**`;
  const onLoopbackRoute = async (route) => {
    clearTimeout(timer);
    resolveCallback(new URL(route.request().url()));
    await route.abort();
  };
  // Consent answers with a 303 to the redirect URI. Routes never see redirect
  // hops, so read the hop from the request event; nothing listens on the
  // loopback port, so the navigation fails without reaching any service.
  const onLoopbackRequest = (request) => {
    if (!request.url().startsWith(loopbackRedirectUri)) return;
    clearTimeout(timer);
    resolveCallback(new URL(request.url()));
  };
  let routeRegistered = false;
  page.on("request", onLoopbackRequest);
  try {
    await page.route(loopbackPattern, onLoopbackRoute);
    routeRegistered = true;
    const authUrl = await client.authorize(issuer, {
      scope,
      redirect_uri: loopbackRedirectUri,
    });
    await page.goto(authUrl.href);
    await page.getByLabel("Email", { exact: true }).evaluate((input, value) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, identity.email);
    const since = Date.now();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const mail = await waitForMailpitCode({
      recipient: identity.email,
      since,
      excludeIds: excludeMailIds,
      baseUrl: mailpitUrl,
    });
    // Set without an input event, so only Verify submits the page.
    await page.getByLabel("Sign-in code").evaluate((input, value) => {
      input.value = value;
    }, mail.code);
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    const consent = page.locator('form[action="/auth/consent"]').filter({
      has: page.locator(`input[name="did"][value="${identity.did}"]`),
    });
    await consent.waitFor({ timeout: 30_000 });
    await consent
      .getByRole("button", { name: "Authorize", exact: true })
      .click();
    const redirected = await callback;
    const { session } = await client.callback(redirected.searchParams);
    assert.equal(session.sub, identity.did);
    const stored = sessions.get(session.sub);
    assert.ok(
      typeof stored?.tokenSet?.access_token === "string" &&
        stored.tokenSet.access_token.length > 0,
      "loopback OAuth session must yield an access_token",
    );
    assert.ok(
      typeof stored?.dpopJwk?.d === "string",
      "loopback OAuth session must retain its private dpopJwk",
    );
    return {
      clientId,
      accessToken: stored.tokenSet.access_token,
      refreshToken: stored.tokenSet.refresh_token ?? null,
      dpopJwk: stored.dpopJwk,
      mailMessageId: mail.messageId,
    };
  } finally {
    clearTimeout(timer);
    page.off("request", onLoopbackRequest);
    if (routeRegistered)
      await page.unroute(loopbackPattern, onLoopbackRoute).catch(() => {});
  }
}

export function hasDpopError(wwwAuthenticate, errorCode) {
  if (typeof wwwAuthenticate !== "string" || /[\r\n]/.test(wwwAuthenticate))
    return false;
  const trimmed = wwwAuthenticate.trimEnd();
  if (trimmed.length < 5 || trimmed.slice(0, 4).toLowerCase() !== "dpop")
    return false;
  const rest = trimmed.slice(4);
  if (rest[0] !== " " && rest[0] !== "\t") return false;
  return rest
    .split(",")
    .some((param) => param.trim().toLowerCase() === `error="${errorCode}"`);
}

// Expected outcomes consume the request sequence, not just the set of completed
// responses. A nonce challenge has no write effect and only qualifies with an
// observed terminal response at the same method and endpoint.
export function matchDepartureAttempts(attempts, expected) {
  let index = 0;
  const nonceSignal = ({ error, wwwAuthenticate }) =>
    error === "use_dpop_nonce" ||
    /\buse_dpop_nonce\b/i.test(wwwAuthenticate ?? "");
  const terminal = expected.map(({ origin, pathname, method, outcome }) => {
    const take = () => {
      const attempt = attempts[index++];
      assert.ok(
        attempt &&
          attempt.origin === origin &&
          attempt.pathname === pathname &&
          attempt.method === method,
      );
      assert.ok(Number.isInteger(attempt.result?.status));
      return attempt;
    };
    let attempt = take();
    if (nonceSignal(attempt.result)) {
      const { status, nonce, error, wwwAuthenticate } = attempt.result;
      assert.ok(
        [400, 401].includes(status) &&
          nonce &&
          (error === "use_dpop_nonce" ||
            hasDpopError(wwwAuthenticate, "use_dpop_nonce")),
      );
      attempt = take();
      assert.ok(!nonceSignal(attempt.result));
    }
    assert.equal(attempt.result.status, outcome);
    return attempt;
  });
  assert.equal(index, attempts.length);
  return terminal;
}

export function sessionObservation(response, identity, needsCredentials) {
  if (response.status !== 200) {
    const name = errorName(response);
    assert.ok(
      isAuthRefusal(response.status, name) ||
        ([401, 404].includes(response.status) && name === "AccountNotFound"),
    );
    return { state: "denied" };
  }
  const session = responseBody(response);
  assert.equal(session.did, identity.did);
  assert.equal(session.email, identity.email);
  assert.equal(session.active, false);
  assert.ok([undefined, "deactivated"].includes(session.status));
  if (needsCredentials) {
    assert.equal(typeof session.accessJwt, "string");
    assert.equal(typeof session.refreshJwt, "string");
    assert.ok(session.accessJwt && session.refreshJwt);
  }
  return {
    state: "inactive",
    ...(needsCredentials ? { access: session.accessJwt } : {}),
  };
}

export async function observePartial({
  read,
  initial,
  source,
  destination,
  did,
}) {
  const [head, document, sourceStatus, destinationStatus] =
    await Promise.allSettled([
      (async () => {
        const op = await read("/log/last");
        if (String(await cidForCbor(op)) === initial?.cid) return "unchanged";
        if (!initial) return "baseline-unavailable";
        if (op.prev !== initial.cid) return "diverged";
        await plc.assureValidSig(initial.operation.rotationKeys, op);
        return "signed-successor";
      })(),
      (async () => {
        const doc = await read();
        if (doc.id !== did) return "unresolved";
        const services = doc.service.filter(
          ({ id, type }) =>
            ["#atproto_pds", `${did}#atproto_pds`].includes(id) &&
            type === "AtprotoPersonalDataServer",
        );
        if (services.length !== 1) return "unresolved";
        const origin = httpsOrigin(services[0].serviceEndpoint);
        return origin === source
          ? "source"
          : origin === destination
            ? "destination"
            : "unresolved";
      })(),
      source
        ? repoStatus(source, did)
        : Promise.reject(new Error("Source unknown")),
      repoStatus(destination, did),
    ]);
  return [head, document, sourceStatus, destinationStatus].map((item) =>
    item.status === "fulfilled" ? item.value : "unavailable",
  );
}

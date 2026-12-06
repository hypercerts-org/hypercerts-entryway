// Test support for the departure-facts driver: a fake clock, fake credentials
// and an in-memory model of the sandbox (Entryway, the managed PDS, pds3 and
// the PLC directory) that answers the way plan 013's source readings predict.
// Nothing here opens a socket. Not a test file; the driver's tests import it.
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  verify,
} from "node:crypto";
import { ACCOUNTS, ACCOUNT_STAGES } from "./helpers/departure-facts.mjs";
import {
  DEACTIVATE_SCOPE,
  MIGRATION_REQUIRED_SCOPE,
} from "./helpers/departure-facts-steps.mjs";

// What a provider that does not know the Spaces scope grants for O and for O+.
export const GRANTED_O = `${MIGRATION_REQUIRED_SCOPE} ${DEACTIVATE_SCOPE}`;
export const GRANTED_O_PLUS = `${GRANTED_O} repo:* blob:*/* account:repo?action=manage`;
export const grantedScopeFor = (label) =>
  label === "O" ? GRANTED_O : GRANTED_O_PLUS;

export const SECRET = "eyJhbGciOiJFUzI1NksifQ.s3cr3t-value.sig_9f8e7d";

export const ORIGINS = Object.freeze({
  entryway: "https://entryway.atmosbox.test",
  pds1: "https://cluster1.atmosbox.test",
  pds2: "https://cluster2.atmosbox.test",
  pds3: "https://pds3.atmosbox.test",
  plc: "https://plc.atmosbox.test",
  mailpit: "https://mailpit.atmosbox.test",
});
export const ACCESS = Object.freeze({
  schemaVersion: 1,
  project: "hypercerts-entryway-departure-test",
  sourceUrl: ORIGINS.pds3,
  entrywayUrl: ORIGINS.entryway,
  destinationUrls: [ORIGINS.pds1, ORIGINS.pds2],
  plcUrl: ORIGINS.plc,
  mailpitUrl: ORIGINS.mailpit,
});

export function createFakeClock(startMs = Date.now()) {
  let now = startMs;
  const sleeps = [];
  return {
    now: () => now,
    advance(ms) {
      now += ms;
    },
    async sleepUntil(ms) {
      sleeps.push(ms);
      if (ms > now) now = ms;
    },
    sleeps,
  };
}

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
export const fakeJwt = (claims) =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.sig_9f8e7d`;
export const claimsOf = (token) => {
  try {
    return JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
    );
  } catch {
    return null;
  }
};

export function respond(status, body, headers = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function newGrant(overrides = {}) {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return {
    clientId: "http://localhost?scope=x",
    issuer: ORIGINS.entryway,
    dpopJwk: privateKey.export({ format: "jwk" }),
    refreshToken: "rt-0",
    scope: "atproto identity:*",
    ...overrides,
  };
}

const CID = (letter) => `bafyrei${letter.repeat(30)}`;
const DID_LETTER = {
  A: "a",
  B: "b",
  W: "w",
  C: "c",
  F4i: "d",
  F4ii: "e",
  F4iii: "f",
};
export const didOf = (account) => `did:plc:${DID_LETTER[account].repeat(24)}`;
export const PASSWORDS = (account) => ({
  password: `pw-${account}-secret`,
  appPassword: `app-${account}-secret`,
  destinationPassword: `dest-${account}-secret`,
});
export const PLC_TOKEN = "ABCDE-FGHIJ";

const TOKEN_SECONDS = 300;
const CAR = Buffer.from("fake-car-bytes");

// The retained source of an account keeps its own keys; pds3 recommends others.
const keysOf = (account) => ({
  retainedKey: `did:key:z-retained-${account}`,
  retainedKem: `did:key:z-kem-retained-${account}`,
  destinationKey: `did:key:z-destination-${account}`,
  destinationKem: `did:key:z-kem-destination-${account}`,
});

/**
 * An in-memory sandbox. `fetch` is what the transport receives. The model:
 * a legacy or OAuth token is stateless and expires after five minutes; an
 * account deactivated through the entryway loses its OAuth grants and its
 * session families; a departed account's service-JWT path (forwarded
 * deactivation, getSession) is refused because the PLC key moved.
 */
export function createFakeSandbox({
  clock,
  options = {},
  stagesAtBuild = {},
} = {}) {
  const requests = [];
  const accounts = {};
  const nonces = new Map();
  let proofsSeen = 0;
  const events = [];
  const state = { signBodies: [], recommendedAtDestination: null };
  for (const key of ACCOUNTS) {
    accounts[key] = {
      key,
      did: didOf(key),
      ...PASSWORDS(key),
      email: `${key.toLowerCase()}@example.test`,
      sourceActive: true,
      plcEndpoint: ORIGINS.pds1,
      destination: false,
      destinationActive: false,
      transitionedAt: null,
      families: [],
      grantsAlive: true,
      repoRev: "2222222222222",
      records: 0,
      blobs: 0,
      ...stagesAtBuild[key],
    };
  }
  const byDid = (did) => Object.values(accounts).find((a) => a.did === did);
  const now = () => clock.now();
  const token = (claims, seconds = TOKEN_SECONDS) =>
    fakeJwt({
      ...claims,
      jti: `j${++proofsSeen}`,
      exp: Math.floor(now() / 1000) + seconds,
    });
  const labelForLegacy = (account, kind) =>
    kind === "A" ? "A" : account.transitionedAt === null ? "L-old" : "L-fresh";
  const departed = (account) => account.plcEndpoint === ORIGINS.pds3;

  const errors = {
    expired: () => respond(400, { error: "ExpiredToken" }),
    invalid: () => respond(401, { error: "InvalidToken" }),
    deactivated: () => respond(401, { error: "AccountDeactivated" }),
  };

  // The principal behind a credential, or the response that refuses it.
  function principal(headers) {
    const authorization = headers.authorization ?? "";
    const [scheme, value] = authorization.split(" ");
    if (!value) return { none: true };
    const claims = claimsOf(value);
    if (!claims) return { refused: errors.invalid() };
    const account = byDid(claims.sub) ?? accounts[claims.acct];
    const expired = claims.exp * 1000 <= now();
    return { scheme, value, claims, account, expired };
  }

  function verifyDpop(call, who) {
    const proof = call.headers.dpop;
    if (!proof) return respond(401, { error: "invalid_token" });
    const [h, p, s] = proof.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
    const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    const ok = verify(
      "sha256",
      Buffer.from(`${h}.${p}`),
      {
        key: createPublicKey({ key: header.jwk, format: "jwk" }),
        dsaEncoding: "ieee-p1363",
      },
      Buffer.from(s, "base64url"),
    );
    const url = new URL(call.url);
    if (
      !ok ||
      claims.htm !== (call.method ?? "GET") ||
      claims.htu !== `${url.origin}${url.pathname}` ||
      (who?.value &&
        claims.ath !==
          createHash("sha256").update(who.value).digest("base64url"))
    )
      return respond(401, { error: "invalid_token" });
    if (options.dpopNonce) {
      const expected = nonces.get(url.origin);
      if (claims.nonce !== expected) {
        const fresh = `nonce-${nonces.size + 1}-${url.origin.length}-${requests.length}`;
        nonces.set(url.origin, fresh);
        return respond(
          url.pathname === "/oauth/token" ? 400 : 401,
          { error: "use_dpop_nonce" },
          {
            "DPoP-Nonce": fresh,
            "WWW-Authenticate": 'DPoP error="use_dpop_nonce"',
          },
        );
      }
    }
    return null;
  }

  const session = (account, password, issuer) => {
    const kind = password === account.appPassword ? "A" : "L";
    const label = issuer === "pds3" ? "pds3" : labelForLegacy(account, kind);
    const family = { issuedAt: now(), kind };
    account.families.push(family);
    return respond(200, {
      did: account.did,
      handle: `${account.key.toLowerCase()}.test`,
      active: issuer === "pds3" ? true : account.sourceActive,
      accessJwt: token({ sub: account.did, lbl: label, aud: "pds" }),
      refreshJwt: token(
        {
          sub: account.did,
          lbl: "R",
          family: account.families.length - 1,
          issuedAt: family.issuedAt,
        },
        90 * 24 * 3600,
      ),
    });
  };

  function xrpc(role, nsid, call, url) {
    const query = Object.fromEntries(url.searchParams.entries());
    const body =
      call.body &&
      typeof call.body === "string" &&
      call.headers["content-type"] === "application/json"
        ? JSON.parse(call.body)
        : null;
    const who = principal(call.headers);
    if (who.refused) return who.refused;
    const dpopRefusal = who.scheme === "DPoP" ? verifyDpop(call, who) : null;
    if (dpopRefusal) return dpopRefusal;
    const { account, claims } = who;
    const label = claims?.lbl;
    const isDpop = who.scheme === "DPoP";
    const staleOrInvalid = () => (isDpop ? errors.invalid() : errors.expired());
    // The PDS verifies an OAuth token statelessly: only the entryway's own
    // origin and token endpoint see the deleted grant.
    const gone = (target) => target && !target.sourceActive;

    switch (nsid) {
      case "com.atproto.server.describeServer":
        return respond(200, {
          did:
            role === "destination-pds"
              ? "did:web:pds3.atmosbox.test"
              : "did:web:cluster1.atmosbox.test",
          availableUserDomains: [".pds3.atmosbox.test"],
        });
      case "com.atproto.server.createSession": {
        const target = byDid(body?.identifier);
        if (!target) return respond(401, { error: "AuthenticationRequired" });
        if (role === "destination-pds") {
          if (
            !target.destination ||
            body.password !== target.destinationPassword
          )
            return respond(401, { error: "AuthenticationRequired" });
          return session(target, body.password, "pds3");
        }
        if (![target.password, target.appPassword].includes(body.password))
          return respond(401, { error: "AuthenticationRequired" });
        return session(target, body.password, "legacy");
      }
      case "com.atproto.server.createAppPassword":
        if (!account || who.expired) return staleOrInvalid();
        return respond(200, { name: body.name, password: account.appPassword });
      case "com.atproto.server.refreshSession": {
        if (!account) return errors.invalid();
        const family = account.families[claims.family];
        if (who.expired) return errors.expired();
        if (
          family &&
          account.transitionedAt !== null &&
          family.issuedAt < account.transitionedAt &&
          !account.sourceActive
        )
          return errors.expired();
        return session(account, account.password, "legacy");
      }
      case "com.atproto.server.getSession":
        if (!account) return errors.invalid();
        if (who.expired) return errors.expired();
        if (departed(account)) return errors.invalid();
        return respond(200, { did: account.did, active: account.sourceActive });
      case "com.atproto.server.deactivateAccount": {
        if (!account) return errors.invalid();
        if (who.expired) return staleOrInvalid();
        if (role === "managed-pds" && departed(account))
          return errors.invalid();
        if (isDpop && !account.grantsAlive) return errors.invalid();
        if (options.deactivateRefused?.includes(account.key))
          return respond(500, { error: "InternalServerError" });
        account.sourceActive = false;
        account.grantsAlive = false;
        account.transitionedAt = now();
        events.push({ type: "deactivated", account: account.key, atMs: now() });
        return respond(200, {});
      }
      case "com.atproto.server.activateAccount": {
        if (role === "destination-pds") {
          if (label !== "pds3") return respond(401, { error: "invalid_token" });
          account.destinationActive = true;
          events.push({
            type: "activated-destination",
            account: account.key,
            atMs: now(),
          });
          return respond(200, {});
        }
        if (isDpop)
          return respond(403, {
            error: "Forbidden",
            message: "Bad token method",
          });
        if (!account || who.expired) return staleOrInvalid();
        account.sourceActive = true;
        account.grantsAlive = true;
        events.push({ type: "reactivated", account: account.key, atMs: now() });
        return respond(200, {});
      }
      case "com.atproto.repo.createRecord":
      case "com.atproto.repo.putRecord": {
        if (!account) return errors.invalid();
        if (who.expired) return staleOrInvalid();
        if (gone(account))
          return isDpop ? errors.invalid() : errors.deactivated();
        account.records += 1;
        events.push({
          type: "record-written",
          account: account.key,
          atMs: now(),
          label,
        });
        return respond(200, {
          uri: `at://${account.did}/x/${account.records}`,
          cid: CID("r"),
        });
      }
      case "com.atproto.repo.uploadBlob": {
        if (role === "destination-pds")
          return respond(200, { blob: { ref: { $link: CID("u") } } });
        if (!account) return errors.invalid();
        if (who.expired) return staleOrInvalid();
        if (label === "S" && claims.lxm !== nsid) return errors.invalid();
        account.blobs += 1;
        events.push({
          type: "blob-written",
          account: account.key,
          atMs: now(),
          label,
        });
        return respond(200, { blob: { ref: { $link: CID("u") } } });
      }
      case "com.atproto.repo.importRepo": {
        if (role === "destination-pds") {
          account.imported = true;
          return respond(200, {});
        }
        if (!account) return errors.invalid();
        if (who.expired) return staleOrInvalid();
        // App passwords and an OAuth grant without account:repo are refused.
        if (label === "A" || label === "O") return errors.invalid();
        account.repoRev = `3${String(requests.length).padStart(12, "3").slice(-12)}`;
        events.push({
          type: "import-written",
          account: account.key,
          atMs: now(),
          label,
        });
        return respond(200, {});
      }
      case "com.atproto.sync.getLatestCommit": {
        const target = byDid(query.did);
        if (!target) return respond(400, { error: "RepoNotFound" });
        if (!who.none) {
          if (who.expired) return staleOrInvalid();
          return respond(200, { cid: CID("c"), rev: target.repoRev });
        }
        if (!target.sourceActive)
          return respond(400, { error: "RepoDeactivated" });
        return respond(200, { cid: CID("c"), rev: target.repoRev });
      }
      case "com.atproto.sync.getRepoStatus": {
        const target = byDid(query.did);
        if (!target) return respond(400, { error: "RepoNotFound" });
        if (role === "destination-pds") {
          if (!target.destination)
            return respond(400, { error: "RepoNotFound" });
          return respond(200, {
            did: target.did,
            active: target.destinationActive,
            ...(target.destinationActive ? {} : { status: "deactivated" }),
          });
        }
        return respond(200, { did: target.did, active: target.sourceActive });
      }
      case "com.atproto.repo.describeRepo": {
        const target = byDid(query.repo);
        if (role === "destination-pds")
          return !target?.destination
            ? respond(400, { error: "RepoNotFound" })
            : respond(200, { did: target.did });
        if (!target) return respond(400, { error: "RepoNotFound" });
        if (!target.sourceActive)
          return respond(400, { error: "RepoDeactivated" });
        return respond(200, { did: target.did });
      }
      case "com.atproto.sync.getRepo":
        return new Response(CAR, {
          status: 200,
          headers: { "content-type": "application/vnd.ipld.car" },
        });
      case "com.atproto.sync.listBlobs":
        return respond(200, { cids: [CID("b")] });
      case "com.atproto.sync.getBlob":
        return new Response("blob-bytes", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      case "com.atproto.repo.listMissingBlobs":
        if (who.none) return errors.invalid();
        if (who.expired) return staleOrInvalid();
        return respond(200, { blobs: [] });
      case "com.atproto.server.checkAccountStatus": {
        if (who.none) return errors.invalid();
        if (who.expired) return staleOrInvalid();
        const target = account;
        return respond(200, {
          activated:
            role === "destination-pds"
              ? target.destinationActive
              : target.sourceActive,
          validDid:
            role !== "destination-pds" ? !departed(target) : departed(target),
          repoCommit: CID("c"),
          repoRev: target.repoRev,
          indexedRecords: target.records,
          expectedBlobs: target.blobs,
          importedBlobs: target.blobs,
        });
      }
      case "com.atproto.space.listSpaces":
        if (who.none) return errors.invalid();
        if (who.expired) return staleOrInvalid();
        return respond(200, { spaces: [] });
      case "com.atproto.identity.getRecommendedDidCredentials": {
        if (who.none) return errors.invalid();
        if (who.expired) return staleOrInvalid();
        const keys = keysOf(account.key);
        const destination = role === "destination-pds";
        const recommended = {
          alsoKnownAs: [`at://${account.key.toLowerCase()}.test`],
          verificationMethods: {
            atproto: destination
              ? keys.destinationKey
              : options.retainedKeyChanged?.includes(account.key)
                ? "did:key:z-changed"
                : keys.retainedKey,
            atproto_kem: destination ? keys.destinationKem : keys.retainedKem,
          },
          rotationKeys: [`did:key:z-rotation-${destination ? "dest" : "src"}`],
          services: {
            atproto_pds: {
              type: "AtprotoPersonalDataServer",
              endpoint: destination ? ORIGINS.pds3 : ORIGINS.pds1,
            },
          },
        };
        if (destination) state.recommendedAtDestination = recommended;
        return respond(200, recommended);
      }
      case "com.atproto.server.getServiceAuth": {
        if (who.none) return errors.invalid();
        if (who.expired) return staleOrInvalid();
        if (options.serviceAuthRefused && role === "destination-pds")
          return respond(400, { error: "InvalidRequest" });
        const aud = query.aud;
        const issuedLabel = role === "destination-pds" ? "S" : "svc";
        return respond(200, {
          token: token(
            { sub: account.did, lbl: issuedLabel, aud, lxm: query.lxm },
            60,
          ),
        });
      }
      case "com.atproto.server.createAccount": {
        const target = byDid(body?.did);
        const service = principal(call.headers);
        if (
          !target ||
          service.claims?.lxm !== "com.atproto.server.createAccount" ||
          service.expired
        )
          return errors.invalid();
        target.destination = true;
        target.destinationPassword = body.password;
        target.destinationEmail = body.email;
        target.destinationHandle = body.handle;
        return respond(200, { did: target.did });
      }
      case "com.atproto.identity.requestPlcOperationSignature":
        if (!account || who.expired) return staleOrInvalid();
        events.push({
          type: "plc-token-requested",
          account: account.key,
          atMs: now(),
        });
        return respond(200, {});
      case "com.atproto.identity.signPlcOperation":
        if (!account || who.expired) return staleOrInvalid();
        if (body?.token !== PLC_TOKEN)
          return respond(400, { error: "InvalidRequest" });
        state.signBodies.push(body);
        return respond(200, {
          operation: { type: "plc_operation", sig: "operation-signature" },
        });
      case "com.atproto.identity.submitPlcOperation":
        if (label !== "pds3") return errors.invalid();
        if (options.submitRefused?.includes(account.key))
          return respond(500, { error: "InternalServerError" });
        account.plcEndpoint = ORIGINS.pds3;
        account.transitionedAt = now();
        events.push({
          type: "plc-submitted",
          account: account.key,
          atMs: now(),
        });
        return respond(200, {});
      default:
        return respond(501, { error: "MethodNotImplemented" });
    }
  }

  async function fetchImpl(input, init = {}) {
    clock.advance(20);
    const url = new URL(String(input));
    const call = {
      url: String(input),
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: init.body,
    };
    requests.push({
      url: call.url,
      method: call.method,
      atMs: now(),
      headers: call.headers,
      body: call.body,
    });
    if (options.networkDown?.includes(url.origin))
      throw new Error("connection refused");
    if (url.origin === ORIGINS.plc) {
      const did = decodeURIComponent(url.pathname.split("/")[1]);
      const target = byDid(did);
      if (!target) return respond(404, { message: "not found" });
      if (url.pathname.endsWith("/data")) {
        const keys = keysOf(target.key);
        const onDestination = departed(target);
        return respond(200, {
          verificationMethods: {
            atproto: onDestination ? keys.destinationKey : keys.retainedKey,
            atproto_kem: onDestination ? keys.destinationKem : keys.retainedKem,
          },
          rotationKeys: ["did:key:z-rotation"],
          alsoKnownAs: [`at://${target.key.toLowerCase()}.test`],
          services: {
            atproto_pds: {
              type: "AtprotoPersonalDataServer",
              endpoint: target.plcEndpoint,
            },
          },
        });
      }
      if (url.pathname.endsWith("/log/audit"))
        return respond(200, [
          { cid: CID("q"), nullified: false },
          ...(departed(target) ? [{ cid: CID("r"), nullified: false }] : []),
        ]);
      return respond(404, {});
    }
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return respond(200, {
        issuer: ORIGINS.entryway,
        token_endpoint: `${ORIGINS.entryway}/oauth/token`,
      });
    if (url.pathname === "/oauth/token") {
      const dpop = verifyDpop({ ...call }, null);
      if (dpop) return dpop;
      const form = new URLSearchParams(call.body);
      const [, key, label, n] = (form.get("refresh_token") ?? "").split(":");
      const account = accounts[key];
      if (
        !account ||
        !account.grantsAlive ||
        Number(n) !== (account.grantCounters?.[label] ?? 0)
      )
        return respond(400, { error: "invalid_grant" });
      account.grantCounters = {
        ...account.grantCounters,
        [label]: Number(n) + 1,
      };
      return respond(200, {
        access_token: token({ sub: account.did, lbl: label, aud: "pds" }),
        refresh_token: `rt:${key}:${label}:${Number(n) + 1}`,
        token_type: "DPoP",
        scope: grantedScopeFor(label),
        expires_in: TOKEN_SECONDS,
      });
    }
    const role =
      url.origin === ORIGINS.pds3
        ? "destination-pds"
        : url.origin === ORIGINS.pds1
          ? "managed-pds"
          : url.origin === ORIGINS.entryway
            ? "entryway"
            : null;
    if (!role || !url.pathname.startsWith("/xrpc/")) return respond(404, {});
    return xrpc(role, url.pathname.slice(6), call, url);
  }

  return {
    fetch: fetchImpl,
    requests,
    accounts,
    events,
    signBodies: state.signBodies,
    get recommendedAtDestination() {
      return state.recommendedAtDestination;
    },
    grantFor: (account, label) =>
      newGrant({
        refreshToken: `rt:${account}:${label}:0`,
        scope: grantedScopeFor(label),
      }),
  };
}

export const readPlcTokenFake = async () => PLC_TOKEN;

export const createFreshSandbox = (parameters) => createFakeSandbox(parameters);

// The project as restored: A and B departed (source still active), W, F4ii and
// F4iii with an imported, inactive destination account, C and F4i untouched.
export function createRestoredSandbox(parameters) {
  const departed = {
    plcEndpoint: ORIGINS.pds3,
    destination: true,
    destinationActive: true,
    records: 2,
    blobs: 1,
  };
  const prepared = { destination: true, records: 2, blobs: 1 };
  return createFakeSandbox({
    ...parameters,
    stagesAtBuild: {
      A: departed,
      B: departed,
      W: prepared,
      F4ii: prepared,
      F4iii: prepared,
      C: { records: 2, blobs: 1 },
      F4i: { records: 2, blobs: 1 },
    },
  });
}

const GRANT_LABELS = {
  A: ["O", "O+"],
  B: ["O", "O+"],
  W: ["O", "O+"],
  F4i: ["O"],
  F4ii: ["O"],
  F4iii: ["O"],
  C: [],
};

/** What the browser part of the build hands the build run, per account. */
export function identitiesFor(sandbox) {
  return Object.fromEntries(
    ACCOUNTS.map((key) => [
      key,
      {
        did: sandbox.accounts[key].did,
        email: sandbox.accounts[key].email,
        handle: `${key.toLowerCase()}.entryway.atmosbox.test`,
        password: sandbox.accounts[key].password,
        grants: Object.fromEntries(
          GRANT_LABELS[key].map((label) => [
            label,
            sandbox.grantFor(key, label),
          ]),
        ),
      },
    ]),
  );
}

/** The bundle files a restored run reads, as the build would have written them. */
export function makeBundle(sandbox, { summary = { departure: "ok" } } = {}) {
  const identities = identitiesFor(sandbox);
  const sidecar = {
    version: 1,
    accounts: Object.fromEntries(
      ACCOUNTS.map((key) => [
        key,
        {
          did: identities[key].did,
          email: identities[key].email,
          handle: identities[key].handle,
          password: identities[key].password,
          ...(["A", "B"].includes(key)
            ? { appPassword: sandbox.accounts[key].appPassword }
            : {}),
          destination: {
            email: `dest-${identities[key].email}`,
            handle: `${key.toLowerCase()}.pds3.atmosbox.test`,
            password: sandbox.accounts[key].destinationPassword,
          },
          grants: identities[key].grants,
        },
      ]),
    ),
  };
  const facts = {
    accountStages: Object.fromEntries(
      ACCOUNTS.map((key) => [key, ACCOUNT_STAGES[key].stage]),
    ),
    dids: Object.fromEntries(
      ACCOUNTS.map((key) => [
        key,
        {
          plcHeadCid: CID("p"),
          repoCid: CID("c"),
          repoRev: "2222222222222",
        },
      ]),
    ),
  };
  const preDeparture = Object.fromEntries(
    ["A", "B"].map((key) => [
      key,
      {
        atproto: keysOf(key).retainedKey,
        atprotoKem: keysOf(key).retainedKem,
        endpoint: ORIGINS.pds1,
      },
    ]),
  );
  return { sidecar, facts, preDeparture, summary };
}

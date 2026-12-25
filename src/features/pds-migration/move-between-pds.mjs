import {
  verifyFrozenRepositoryRoot,
  verifyRepositorySnapshot,
  verifyRetainedRepositories,
} from "../../pds/repository-verification.js";
import {
  verifySpaceMetaMatches,
  verifySpaceMetaSnapshot,
  verifySpaceRepoMatches,
  verifySpaceRepoSnapshot,
} from "../../pds/space-verification.js";
import {
  kemKeyResult,
  noExternalResult,
  requestDigest,
  signingKeyResult,
} from "../../accounts/operation-ownership.js";
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import { importJWK, SignJWT } from "jose";
import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import { spaceHostAud } from "@atproto/space";
import { SpaceRef } from "@atproto/syntax";
import { HttpError } from "../../http/http-error.mjs";
import { adminAuditEvent, hostCheckOf } from "../../accounts/admin-audit.js";
import { DomainError } from "../../accounts/errors.js";
import { isTakenDown } from "../../accounts/takedown.js";
import { registryPlcEndpoint } from "../../plc/policy.js";
import { readCustodyObservation } from "../../plc/observations.js";
import {
  isReservedKemKey,
  readXrpcResponse,
  reportsNoKemReservation,
  reserveKemKeyMethod,
} from "../../pds/xrpc-response.js";
import { snapshotPdsRegistryVerifier } from "../../pds/registry-targets.mjs";
import {
  authorizeRegistryAttempt,
  authorizeRegistryTarget,
} from "../../pds/registry-policy.mjs";
import { registryPdsFetch } from "../../pds/registry-transport.mjs";
import { createContentTakedownClient } from "../../pds/content-takedown.js";
import { publishRetainedReturn } from "./publish-retained-return.mjs";

const error = (name, message, status = 400) =>
  new HttpError(status, name, message);
const PHASES = [
  "authorized",
  "return-pending",
  "source-frozen",
  "snapshot-ready",
  "operation-ready",
  "target-created",
  "repo-imported",
  "blobs-imported",
  "target-ready",
  "complete",
];
/** Why an admitted move cannot go on, by the code that stopped it. */
const STOPPED_MOVE = {
  IdentityChanged:
    "The account's DID document changed, so the move cannot go on. Cancel it if it has not started; otherwise it needs operator reconciliation.",
  SourceChanged:
    "The source PDS does not hold the account as the move left it, so the move cannot go on. It needs operator reconciliation.",
  PdsLifecycleIneligible:
    "The destination can no longer accept this move. If the move has not started, cancel it and start another one; otherwise it needs operator reconciliation.",
  TargetAccountExists:
    "The destination already holds this account in a state that the move cannot use. If the move has not started, cancel it; otherwise it needs operator reconciliation.",
  MigrationLimitExceeded:
    "The account is larger than a move may copy, so it stays deactivated. Ask whoever runs this Entryway to raise migrationMaxBytes or migrationMaxBlobs in the service configuration file of every node and to restart the nodes. Entryway then goes on with the move.",
  SpacesMigrationLimitExceeded:
    "The account's Spaces exceed configured migration limits. Raise migrationMaxSpaces, migrationMaxBlobs, or migrationMaxBytes before retrying.",
  SpacesMigrationUnsupported:
    "The destination PDS does not support Spaces migration for this account.",
  SpacesRetainedDivergence:
    "The retained destination holds an active Space absent from the current source.",
};
/** What a move ends at its source freeze and at its completion. The journal
 * says who authorized it, because a move can be finished without a caller. A
 * PDS operator's move leaves the browser sessions of the person, which can
 * cover accounts on other hosts. */
const revocationOf = ({ authorization }) => ({
  credentials: true,
  preserveBrowserSessions:
    authorization?.kind === "admin" &&
    authorization.actorRole === "pds-operator",
});
const isStopCode = (code) =>
  typeof code === "string" && Object.hasOwn(STOPPED_MOVE, code);
const errorCode = /^[A-Za-z][A-Za-z0-9]{0,127}$/;
/** What an answer larger than this says is about the PDS, not the account. */
const METADATA_LIMIT = 1_000_000;
/** How many blobs a move asks the source about at the same time. */
const BLOB_STATUS_READS = 8;
/** The failures whose name and message a PDS chose, or could have. */
const pdsFailures = new WeakSet();
const fromPds = (failure) => {
  pdsFailures.add(failure);
  return failure;
};
/** The failures of a read that went over the configured byte limit. */
const overruns = new WeakSet();
const basic = (pds) =>
  `Basic ${Buffer.from(`admin:${pds.adminPassword}`).toString("base64")}`;
const isStockBlobAbsent = (failure) =>
  failure?.status === 400 &&
  (failure.error === "BlobNotFound" ||
    (failure.error === "InvalidRequest" &&
      failure.message === "Blob not found"));
const compareStrings = (a, b) => Number(a > b) - Number(a < b);
const spaceKey = (uri) => createHash("sha256").update(uri).digest("hex");
const spaceDataBase64 = (value) =>
  typeof value === "string"
    ? value
    : typeof value?.$bytes === "string"
      ? value.$bytes
      : undefined;
const isSpaceEndpointAbsent = (e) =>
  e?.status === 501 ||
  e?.status === 404 ||
  e?.error === "MethodNotImplemented" ||
  (e?.status === 400 &&
    e?.error === "InvalidRequest" &&
    String(e?.message).startsWith(
      "No service configured for com.atproto.space.",
    ));
const isSpaceAbsent = (e) =>
  e?.status === 400 &&
  (e?.error === "SpaceNotFound" || e?.error === "RepoNotFound");
const isPrivateIpv4 = (ip) => {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
};
const ipv4FromHex = (hi, lo) => {
  const a = parseInt(hi, 16);
  const b = parseInt(lo, 16);
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
};
const isPrivateIp = (raw) => {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, "");
  const v = isIP(ip);
  if (v === 4) return isPrivateIpv4(ip);
  if (v !== 6) return true;
  const v4 = /^::ffff:(?:0:)?(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (v4) return isPrivateIpv4(v4[1]);
  const hex =
    /^(?:::ffff:(?:0:)?|64:ff9b:(?:1:)?:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(
      ip,
    );
  if (hex) return isPrivateIpv4(ipv4FromHex(hex[1], hex[2]));
  return (
    /^(::|fc|fd|fe[89ab]|ff|100::|2001:db8:|64:ff9b:)/.test(ip) ||
    ip.includes(":ffff:")
  );
};
const canonicalOrigin = (raw) => {
  const u = URL.parse(raw);
  if (
    !u ||
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.pathname !== "/" ||
    u.search ||
    u.hash
  )
    return null;
  return u.origin;
};
const safeNotifyOrigin = async (raw, checkDns) => {
  const u = URL.parse(raw);
  const h = u?.hostname.toLowerCase().replace(/^\[|\]$/g, "") ?? "";
  if (
    !u ||
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    !h ||
    h === "localhost" ||
    /\.(localhost|local|internal)$/.test(h)
  )
    throw new Error("UnsafeEndpoint");
  const family = isIP(h);
  if (family) {
    if (isPrivateIp(h)) throw new Error("UnsafeEndpoint");
    return { origin: u.origin, address: h, family };
  }
  if (!checkDns) return { origin: u.origin, address: null, family: 0 };
  const addrs = await lookup(h, { all: true });
  if (!addrs.length || addrs.some((r) => isPrivateIp(r.address)))
    throw new Error("UnsafeEndpoint");
  return {
    origin: u.origin,
    address: addrs[0].address,
    family: addrs[0].family || isIP(addrs[0].address),
  };
};
const postPinnedNotify = (url, target, init) =>
  new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const body = Buffer.from(init.body, "utf8");
    const req = https.request(
      url,
      {
        method: "POST",
        rejectUnauthorized: true,
        agent: false,
        autoSelectFamily: false,
        lookup: (_h, _o, cb) => cb(null, target.address, target.family),
        headers: {
          ...init.headers,
          "content-length": String(body.length),
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.destroy();
        done(resolve, { ok: status >= 200 && status < 300, status });
      },
    );
    req.on("error", (err) => done(reject, err));
    timer = setTimeout(() => {
      req.destroy();
      done(reject, new Error("NotifyTimeout"));
    }, 5000);
    req.end(body);
  });
const addSpaceOnlyCids = (repoBlobs, spaceOnlyBlobs, cids) => {
  for (const cid of cids) {
    if (!repoBlobs.has(cid)) spaceOnlyBlobs.add(cid);
  }
};

/** Known-account migration between configured PDSs sharing this entryway's trust.
 * The persisted journal is authorization to finish that exact operation after a
 * crash; reconcile() is an internal administrator operation, never a public API.
 * Inject custody bound to db so proof/admission, exact signed intent and history
 * roll back together under the operation fence. Ownership/custody conflicts reject;
 * uncertain writes require recovery authorization and observation before replay.
 * Source data is retained. PLC publication and PDS imports are not one transaction.
 * `authorizeDrainMove` is the drain store's answer to a new drain move's
 * admission ({ drainId, did, transferId }), asked inside the admission
 * transaction; a drain move is refused without it.
 */
export async function createAccountMigration({
  db,
  config,
  accounts,
  custody,
  security,
  transfers,
  placement,
  registryVerifier,
  registryTransport = registryPdsFetch,
  spaceNotifyTransport,
  onSpaceNotifyWarning,
  authorizeDrainMove,
  onMoveCompleted,
}) {
  registryVerifier = snapshotPdsRegistryVerifier(registryVerifier);
  const signingKey = await importJWK(config.jwtJwk, "ES256K");
  const maxBytes = config.migrationMaxBytes ?? 256 * 1024 * 1024;
  const maxBlobs = config.migrationMaxBlobs ?? 1000;
  const maxSpaces = config.migrationMaxSpaces ?? 50;
  const contentTakedown = createContentTakedownClient({
    placement,
    registryVerifier,
    registryTransport,
  });
  const ownership = accounts.ownership;
  const serial = (did, targetPdsId, perform) =>
    accounts.serialized(did, perform, {
      kind: "managed-migration",
      request: { targetPdsId },
    });
  const operationKey = (did) => `migrate:${did}`;
  const browserSelection = Symbol("browser migration selection");
  const transferOwner = (operation) => ({
    did: operation.did,
    operationId: operation.id,
    transferKind: "managed",
  });
  const history = async (did) =>
    (await db.list("migration:history"))
      .map(({ value }) => value)
      .filter((value) => value.did === did);
  const latestDeparture = async (operation, target) => {
    const departures = (await history(operation.did)).filter(
      (item) =>
        item.id !== operation.id &&
        item.sourcePdsId === target.id &&
        // A refused move left nothing behind, whether the destination refused
        // it or a cancel gave it up.
        !(
          item.phase === "refused" &&
          (item.placementRefused === true || item.abandoned === true)
        ),
    );
    if (
      departures.some(
        (item) =>
          item.phase !== "complete" ||
          !Number.isFinite(Date.parse(item.completedAt)),
      )
    )
      return null;
    departures.sort(
      (a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt),
    );
    if (
      departures.length > 1 &&
      Date.parse(departures[0].completedAt) ===
        Date.parse(departures[1].completedAt)
    )
      return null;
    return departures[0] ?? null;
  };
  const read = async (did) =>
    await db.get("migration:operations", operationKey(did));
  const selectorMatches = async (token, operation) => {
    const [selector, , excess] = String(token ?? "").split(".");
    if (!selector || excess || !String(token).includes(".")) return false;
    const challenge = await db.get("security:challenges", selector);
    return Boolean(
      challenge?.consumedAt &&
      challenge.purpose === "account-migrate" &&
      challenge.did === operation.did &&
      challenge.data?.operationId === operation.id,
    );
  };
  const assertRetrySelector = async (operation, input) => {
    if (input[browserSelection] !== undefined) {
      if (
        !operation ||
        ["complete", "refused"].includes(operation.phase) ||
        operation.did !== input.did ||
        operation.targetPdsId !== input.pdsId ||
        operation.id !== input[browserSelection]
      )
        throw error("OperationConflict", "Saved migration changed", 409);
      return;
    }
    const matches =
      input.token && (await selectorMatches(input.token, operation));
    if (
      (input.token && !matches) ||
      (!matches &&
        (await history(operation.did)).filter(
          (item) => item.targetPdsId === input.pdsId,
        ).length > 1)
    )
      throw error(
        "OperationConflict",
        "Retry requires an unambiguous saved migration",
        409,
      );
  };
  const journal = async (operation, changes = {}) => {
    const updated = {
      ...operation,
      ...changes,
      updatedAt: new Date(),
      authorityOperationId: ownership.currentClaim.operationId,
    };
    await db.transact(async () => {
      await db.set("migration:history", operation.id, updated);
      const current = await read(operation.did);
      if (current?.id === operation.id)
        await db.set(
          "migration:operations",
          operationKey(operation.did),
          updated,
        );
    });
    return updated;
  };
  const chooseTarget = async (pdsId, revision) => {
    const candidate = await placement.resolve(pdsId, revision);
    if (!candidate)
      throw error("InvalidPds", "Choose an enrolled destination PDS");
    const resolved = await placement.resolveMigration(
      pdsId,
      candidate.revision,
    );
    if (!resolved)
      throw error("InvalidPds", "The saved destination PDS is unavailable");
    const target = { ...resolved, revision: candidate.revision };
    await authorizeRegistryTarget(placement, registryVerifier, target);
    return target;
  };
  const chooseSource = async (operation) => {
    if (
      !Number.isSafeInteger(operation.sourcePdsRevision) ||
      operation.sourcePdsRevision < 1 ||
      typeof operation.sourcePdsUrl !== "string"
    )
      throw error(
        "OperationRecoveryRequired",
        "The source PDS revision requires reconciliation",
        409,
      );
    const source = await placement.resolveMigration(
      operation.sourcePdsId,
      operation.sourcePdsRevision,
    );
    if (!source || source.url !== operation.sourcePdsUrl)
      throw error(
        "OperationRecoveryRequired",
        "The saved source PDS configuration is unavailable",
        409,
      );
    const savedSource = { ...source, revision: operation.sourcePdsRevision };
    await authorizeRegistryTarget(placement, registryVerifier, savedSource);
    return savedSource;
  };
  const requireOwner = async (principal, did = principal?.did) => {
    if (!principal || principal.did !== did)
      throw error(
        "Forbidden",
        "The authenticated identity must own the migrating DID",
        403,
      );
    const row = await accounts.get(did);
    if (!row || row.did !== did)
      throw error(
        "AuthorityNotManaged",
        "This entryway has no verified account authority for that DID",
        403,
      );
    await security.summary(principal);
    if (
      !["active", "deactivated"].includes(row.status) ||
      row.emailVerified === false
    )
      throw error(
        "AccountUnavailable",
        "Verify an available account before migration",
        403,
      );
    return row;
  };
  const jwt = (did, pds) => {
    const issuedAt = Math.floor(Date.now() / 1000);
    return new SignJWT({ scope: "com.atproto.access" })
      .setProtectedHeader({ typ: "at+jwt", alg: "ES256K" })
      .setIssuer(config.issuer)
      .setSubject(did)
      .setAudience(pds.did)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + 60)
      .setJti(randomUUID())
      .sign(signingKey);
  };
  const fetchPds = async (pds, url, options, limit) => {
    await authorizeRegistryTarget(placement, registryVerifier, pds);
    return registryTransport(url, options, registryVerifier, limit);
  };
  const pdsXrpc = async (pds, method, body, authorization) => {
    const response = await fetchPds(
      pds,
      new URL(`/xrpc/${method}`, pds.internalUrl),
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(authorization ? { authorization } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      },
      65536,
    );
    try {
      return await readXrpcResponse(response, pds.internalUrl, method);
    } catch (error_) {
      throw fromPds(error_);
    }
  };
  const userCall = async (did, pds, method, body) =>
    pdsXrpc(pds, method, body, `Bearer ${await jwt(did, pds)}`);
  const setActive = (did, pds, active, step, guard, verifyApplied) =>
    ownership.dispatch(
      {
        step,
        target: pds.url,
        method: "com.atproto.admin.updateSubjectStatus",
        intent: { did, active },
        ...(guard ? { beforeFirst: guard } : {}),
        ...(placement
          ? {
              authorizeAttempt: authorizeRegistryAttempt(
                db,
                placement,
                registryVerifier,
                pds,
              ),
            }
          : {}),
      },
      {
        ...noExternalResult,
        send: async () => {
          if (guard) await guard();
          await ownership.assertActive();
          return pdsXrpc(
            pds,
            "com.atproto.admin.updateSubjectStatus",
            {
              subject: { $type: "com.atproto.admin.defs#repoRef", did },
              deactivated: { applied: !active },
            },
            basic(pds),
          );
        },
        observe: async () => {
          const status = await userCall(
            did,
            pds,
            "com.atproto.server.checkAccountStatus",
          );
          if (typeof status.activated !== "boolean")
            return { state: "diverged" };
          if (status.activated === active && verifyApplied)
            await verifyApplied();
          return {
            state: status.activated === active ? "applied" : "unapplied",
            result: {},
          };
        },
      },
    );
  const reserveKey = async (did, target, head) => {
    const reservation = await placement.read(ownership.currentClaim);
    return ownership.dispatch(
      {
        step: `reserve-target-key:${head}`,
        target: target.url,
        method: "com.atproto.server.reserveSigningKey",
        intent: { did },
        authorizeAttempt: authorizeRegistryAttempt(
          db,
          placement,
          registryVerifier,
          target,
        ),
        ...(reservation?.state !== "dispatched"
          ? {
              authorizeFirst: (claim, descriptor) =>
                placement.beginFirstDispatch(claim, reservation.id, descriptor),
            }
          : {}),
      },
      {
        ...signingKeyResult,
        send: () =>
          pdsXrpc(target, "com.atproto.server.reserveSigningKey", {
            did,
          }),
        observe: async () => ({ state: "replay-safe" }),
      },
    );
  };
  // Reserved right after the signing key, under the same claim and placement.
  // The move names this key; a destination with no such method holds none.
  const reserveKemKey = (did, target, head) =>
    ownership.dispatch(
      {
        step: `reserve-target-kem-key:${head}`,
        target: target.url,
        method: reserveKemKeyMethod,
        intent: { did },
        authorizeAttempt: authorizeRegistryAttempt(
          db,
          placement,
          registryVerifier,
          target,
        ),
      },
      {
        ...kemKeyResult,
        send: async () => {
          try {
            const reply = await pdsXrpc(target, reserveKemKeyMethod, { did });
            // Only a definite not-implemented answer (below) means "no key";
            // a success reply must carry a real did:key.
            if (!isReservedKemKey(reply?.kemKey))
              throw error(
                "SchemaConflict",
                "The reserved KEM key requires operator inspection",
                503,
              );
            return reply;
          } catch (error_) {
            if (
              reportsNoKemReservation(
                error_.status,
                error_.error,
                error_.message,
              )
            )
              return { kemKey: null };
            throw error_;
          }
        },
        observe: async () => ({ state: "replay-safe" }),
      },
    );
  /** `limit` is the configured byte limit, or what is left of it, unless the
   * caller names another set than `overruns` for a failure of going over it. */
  const request = async (
    pds,
    url,
    init = {},
    limit = maxBytes,
    whenOver = overruns,
  ) => {
    const response = await fetchPds(
      pds,
      url,
      {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      },
      limit,
    );
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw fromPds(
        error(
          body.error ?? "MigrationUpstreamError",
          body.message ?? `Migration request failed (${response.status})`,
          response.status,
        ),
      );
    }
    const chunks = [];
    let total = 0;
    try {
      for await (const chunk of response.body ?? []) {
        total += chunk.length;
        if (total > limit)
          throw error(
            "MigrationLimitExceeded",
            "Migration snapshot exceeds the configured size limit",
            413,
          );
        chunks.push(chunk);
      }
    } catch (error_) {
      // The registry transport cuts the answer off before it is counted here,
      // and only its message says so.
      if (
        error_.error === "MigrationLimitExceeded" ||
        error_.message === "PdsResponseTooLarge"
      )
        whenOver.add(error_);
      throw error_;
    }
    return {
      bytes: Buffer.concat(chunks),
      type: response.headers.get("content-type") ?? "application/octet-stream",
    };
  };
  const requestMetadata = (pds, url, init) =>
    request(pds, url, init, METADATA_LIMIT, pdsFailures);
  const getUrl = (pds, method, params) => {
    const url = new URL(`/xrpc/${method}`, pds.internalUrl);
    for (const [key, value] of Object.entries(params))
      if (value !== undefined) url.searchParams.set(key, value);
    return url;
  };
  /** The CIDs of the blobs that the account's records use. */
  const listSourceBlobs = async function* (did, source) {
    let cursor;
    for (;;) {
      const result = await requestMetadata(
        source,
        getUrl(source, "com.atproto.sync.listBlobs", {
          did,
          limit: "1000",
          cursor,
        }),
        { headers: { authorization: basic(source) } },
      );
      const list = JSON.parse(result.bytes.toString());
      yield* list.cids;
      if (!list.cids.length || !list.cursor || list.cursor === cursor) return;
      cursor = list.cursor;
    }
  };
  const bearerAuth = async (did, pds) => ({
    authorization: `Bearer ${await jwt(did, pds)}`,
  });
  const listSpacePages = async (did, pds, method, params, field) => {
    const out = [];
    let cursor;
    for (;;) {
      const res = await requestMetadata(
        pds,
        getUrl(pds, method, { ...params, cursor }),
        { headers: await bearerAuth(did, pds) },
      );
      const page = JSON.parse(res.bytes.toString());
      const items = Array.isArray(page[field]) ? page[field] : [];
      out.push(...items);
      if (!items.length || !page.cursor || page.cursor === cursor) return out;
      cursor = page.cursor;
    }
  };
  const listSourceSpaces = async (did, pds) => {
    let raw;
    try {
      raw = await listSpacePages(
        did,
        pds,
        "com.atproto.space.listSpaces",
        { limit: "100" },
        "spaces",
      );
    } catch (e) {
      if (isSpaceEndpointAbsent(e)) return { supported: false, spaces: [] };
      throw e;
    }
    const byUri = new Map();
    for (const s of raw)
      if (typeof s?.space === "string" && !byUri.has(s.space))
        byUri.set(s.space, s);
    return {
      supported: true,
      spaces: [...byUri.values()].sort((a, b) =>
        compareStrings(a.space, b.space),
      ),
    };
  };
  const listSpaceBlobs = (did, pds, space) =>
    listSpacePages(
      did,
      pds,
      "com.atproto.space.listBlobs",
      { space, repo: did, limit: "1000" },
      "cids",
    );
  const reqSpace = async (pds, method, params, did, limit) => {
    try {
      return await request(
        pds,
        getUrl(pds, method, params),
        { headers: await bearerAuth(did, pds) },
        limit,
      );
    } catch (e) {
      if (overruns.has(e) || e.error === "MigrationLimitExceeded")
        throw error(
          "SpacesMigrationLimitExceeded",
          "Space data exceeds migration byte limit",
          413,
        );
      throw e;
    }
  };
  const snapshotSpaceBlobs = async (op, src, space, st) => {
    for (const cid of await listSpaceBlobs(op.did, src, space)) {
      if (st.pub.has(cid) || st.seen.has(cid)) continue;
      if (st.pub.size + st.blobs.length >= maxBlobs)
        throw error(
          "SpacesMigrationLimitExceeded",
          "Too many blobs across Spaces",
          413,
        );
      const b = await reqSpace(
        src,
        "com.atproto.space.getBlob",
        { space, repo: op.did, cid },
        op.did,
        maxBytes - st.bytes,
      );
      st.bytes += b.bytes.length;
      st.seen.add(cid);
      st.blobs.push({ cid, space });
      await db.set("migration:snapshots", `${op.id}/blob/${cid}`, {
        base64: b.bytes.toString("base64"),
        size: b.bytes.length,
        type: b.type,
      });
    }
  };
  const snapshotSpaces = async (op, src, blobs, totalBytes) => {
    const { spaces } = await listSourceSpaces(op.did, src);
    if (spaces.length > maxSpaces)
      throw error(
        "SpacesMigrationLimitExceeded",
        "Too many Spaces for this migration",
        413,
      );
    const st = {
      bytes: totalBytes,
      pub: new Set(blobs),
      seen: new Set(),
      blobs: [],
    };
    const manifest = [];
    for (const entry of spaces) {
      const isAuthority = SpaceRef.parse(entry.space).spaceDid === op.did;
      const key = spaceKey(entry.space);
      if (isAuthority) {
        const meta = await reqSpace(
          src,
          "com.atproto.space.exportSpaceMeta",
          { space: entry.space },
          op.did,
          maxBytes - st.bytes,
        );
        await verifySpaceMetaSnapshot(meta.bytes, entry.space);
        st.bytes += meta.bytes.length;
        await db.set("migration:snapshots", `${op.id}/space-meta/${key}`, {
          base64: meta.bytes.toString("base64"),
          size: meta.bytes.length,
        });
      }
      const hasRepo = entry.repoRev !== undefined;
      if (hasRepo) {
        const repoStar = await reqSpace(
          src,
          "com.atproto.space.getRepo",
          { space: entry.space, repo: op.did },
          op.did,
          maxBytes - st.bytes,
        );
        await verifySpaceRepoSnapshot(
          repoStar.bytes,
          entry.space,
          op.did,
          spaceDataBase64(entry.data),
        );
        st.bytes += repoStar.bytes.length;
        await db.set("migration:snapshots", `${op.id}/space-repo/${key}`, {
          base64: repoStar.bytes.toString("base64"),
          size: repoStar.bytes.length,
        });
        await snapshotSpaceBlobs(op, src, entry.space, st);
      }
      manifest.push({ space: entry.space, key, isAuthority, hasRepo });
    }
    return { spaces: manifest, spaceBlobs: st.blobs, totalBytes: st.bytes };
  };
  const snapshot = async (operation, source) => {
    const status = await userCall(
      operation.did,
      source,
      "com.atproto.server.checkAccountStatus",
    );
    if (status.activated !== false)
      throw error(
        "SourceChanged",
        "Source deactivation was not observed; operator reconciliation is required",
        409,
      );
    const repo = await request(
      source,
      getUrl(source, "com.atproto.sync.getRepo", { did: operation.did }),
      {
        headers: { authorization: basic(source) },
      },
    );
    const importRoot = await verifyFrozenRepositoryRoot(
      repo.bytes,
      operation.did,
      operation.sourceSigningKey,
      status.repoCommit,
    );
    await db.set("migration:snapshots", `${operation.id}/repo`, {
      base64: repo.bytes.toString("base64"),
      size: repo.bytes.length,
    });
    const blobs = [];
    let totalBytes = repo.bytes.length;
    for await (const cid of listSourceBlobs(operation.did, source)) {
      if (blobs.length >= maxBlobs)
        throw error(
          "MigrationLimitExceeded",
          "Too many blobs for this spike migration",
          413,
        );
      const blob = await request(
        source,
        getUrl(source, "com.atproto.sync.getBlob", {
          did: operation.did,
          cid,
        }),
        { headers: { authorization: basic(source) } },
        maxBytes - totalBytes,
      );
      totalBytes += blob.bytes.length;
      blobs.push(cid);
      await db.set("migration:snapshots", `${operation.id}/blob/${cid}`, {
        base64: blob.bytes.toString("base64"),
        size: blob.bytes.length,
        type: blob.type,
      });
    }
    const spaceData = await snapshotSpaces(
      operation,
      source,
      blobs,
      totalBytes,
    );
    return await journal(operation, {
      phase: "snapshot-ready",
      snapshot: {
        status,
        importRoot,
        blobs,
        totalBytes: spaceData.totalBytes,
        ...(spaceData.spaces.length
          ? { spaces: spaceData.spaces, spaceBlobs: spaceData.spaceBlobs }
          : {}),
      },
      importedBlobs: [],
      ...(spaceData.spaces.length
        ? {
            importedSpaceMeta: [],
            importedSpaceRepos: [],
            importedSpaceBlobs: [],
          }
        : {}),
    });
  };
  const authorizeSigned = async (
    operation,
    signed,
    facts,
    cid,
    changes,
    authorize,
  ) => {
    const result = await db.transact(async () => {
      const row = await accounts.get(operation.did);
      if (
        !row ||
        !["active", "deactivated"].includes(row.status) ||
        row.pdsId !== operation.sourcePdsId ||
        row.handle !== operation.handle
      )
        throw error("AccountUnavailable", "Migration authority changed", 409);
      if (authorize) {
        try {
          await authorize();
        } catch (error_) {
          if (
            ["InvalidToken", "ExpiredToken", "RateLimitExceeded"].includes(
              error_.error ?? error_.code,
            )
          )
            return { failure: error_ };
          throw error_;
        }
      } else {
        const saved = await db.get("migration:history", operation.id);
        if (
          !saved ||
          saved.authorityOperationId !== ownership.currentClaim.operationId ||
          saved.targetPdsId !== operation.targetPdsId ||
          saved.phase === "complete"
        )
          throw error(
            "OperationPending",
            "The authorized migration journal changed",
            409,
          );
      }
      await custody.recordSigned({
        id: randomUUID(),
        did: operation.did,
        cid,
        operation: facts,
        kind: "signed",
        operationId: ownership.currentClaim.operationId,
        provenance: "entryway-authorized",
        at: new Date().toISOString(),
      });
      // Proof/admission, custody and exact signed dispatch intent share one commit.
      // Nothing after this callback may overwrite it with an older in-memory journal.
      await journal(operation, { ...changes, plcOp: signed, plcOpCid: cid });
      await ownership.checkpoint("migration-authorized", {
        did: operation.did,
        targetPdsId: operation.targetPdsId,
      });
      return { failure: null };
    });
    // Wrong guesses commit counters; history/fence failures roll back everything.
    if (result.failure) throw result.failure;
  };
  const prepareOperation = async (operation, target, authorize) => {
    await accounts.observeCustody?.(operation.did);
    const current = await accounts.plcClient.getLastOp(operation.did);
    if (current.type === "plc_tombstone")
      throw error(
        "InvalidPlcOperation",
        "Cannot migrate a tombstoned identity",
      );
    const normalized = plc.normalizeOp(current);
    if (typeof normalized.verificationMethods.atproto !== "string")
      throw error(
        "IdentityChanged",
        "The source PLC head has no repository signing key",
        409,
      );
    if (!normalized.rotationKeys.includes(accounts.plcSigner.publicKey()))
      throw error(
        "AuthorityNotManaged",
        "This entryway is not an authorized PLC rotation signer",
        403,
      );
    const source = await chooseSource(operation);
    // Existing PLC documents may contain the canonical URL with its trailing
    // slash, while new stock documents use the origin. Both identify this exact
    // recorded source; the signed operation still binds the observed PLC head.
    const sourceEndpoints = [source.url];
    sourceEndpoints.push(
      registryPlcEndpoint(source.url, source.stagedIncomingMigration === true),
    );
    if (!sourceEndpoints.includes(normalized.services.atproto_pds?.endpoint))
      throw error(
        "IdentityChanged",
        "The DID document no longer points at the recorded source PDS",
        409,
      );
    const reservedKey =
      operation.returnIntent?.signingKey ??
      (
        await reserveKey(
          operation.did,
          target,
          (await cidForCbor(current)).toString(),
        )
      ).signingKey;
    // A return names the retained host's own key, read at intent time.
    const kemKey = operation.returnIntent
      ? operation.returnIntent.kemKey
      : ((
          await reserveKemKey(
            operation.did,
            target,
            (await cidForCbor(current)).toString(),
          )
        ).kemKey ?? undefined);
    const kemChange = kemKey === undefined ? {} : { kemKey };
    if (
      kemKey === undefined &&
      (await listSourceSpaces(operation.did, source)).spaces.length > 0
    )
      throw error(
        "SpacesMigrationUnsupported",
        "The destination PDS does not support Spaces KEM keys",
        409,
      );
    const expected = await accounts.plcSigner.signManagedMove(
      current,
      { repositoryKey: reservedKey, kemKey },
      operation.targetPlcEndpoint,
      async (candidate, facts) => {
        if (operation.requestedPlcOp) {
          await plc.assureValidOp(operation.requestedPlcOp);
          await plc.assureValidSig(
            [accounts.plcSigner.publicKey()],
            operation.requestedPlcOp,
          );
          const supplied = Object.fromEntries(
            Object.entries(operation.requestedPlcOp).filter(
              ([key]) => key !== "sig",
            ),
          );
          if (
            String(await cidForCbor(facts)) !==
            String(await cidForCbor(supplied))
          )
            throw error(
              "InvalidPlcOperation",
              "Migration operation differs from the reserved target intent",
            );
        }
        const signed = operation.requestedPlcOp ?? candidate;
        await authorizeSigned(
          operation,
          signed,
          facts,
          String(await cidForCbor(signed)),
          {
            signingKey: reservedKey,
            ...kemChange,
            sourceSigningKey: normalized.verificationMethods.atproto,
          },
          authorize,
        );
      },
    );
    const signed = operation.requestedPlcOp ?? expected;
    await plc.assureValidOp(signed);
    await plc.assureValidSig([accounts.plcSigner.publicKey()], signed);
    const { sig: _expectedSig, ...expectedUnsigned } = expected;
    const { sig: _suppliedSig, ...suppliedUnsigned } = signed;
    if (
      (await cidForCbor(expectedUnsigned)).toString() !==
      (await cidForCbor(suppliedUnsigned)).toString()
    )
      throw error(
        "InvalidPlcOperation",
        "Migration operation must preserve this account authority and use the reserved target key and endpoint",
      );
    // A signed UPDATE has non-null prev. Persist before target create posts it to PLC.
    return {
      ...operation,
      plcOp: signed,
      plcOpCid: (await cidForCbor(signed)).toString(),
      signingKey: reservedKey,
      ...kemChange,
      sourceSigningKey: normalized.verificationMethods.atproto,
    };
  };
  const probeTarget = async (operation, target) => {
    try {
      const result = await requestMetadata(
        target,
        getUrl(target, "com.atproto.admin.getAccountInfo", {
          did: operation.did,
        }),
        { headers: { authorization: basic(target) } },
      );
      return JSON.parse(result.bytes.toString());
    } catch (error_) {
      if (
        ["AccountNotFound", "RepoNotFound", "NotFound"].includes(
          error_.error,
        ) ||
        error_.status === 404
      )
        return null;
      throw error_;
    }
  };
  // A retained actor is not an empty migration destination. Record the exact
  // former-host baseline before any source or PLC mutation, and recheck it on
  // every retry. Older journals without a saved host identity cannot qualify.
  const retainReturnIntent = async (operation, target) => {
    const latest = await latestDeparture(operation, target);
    const prior = operation.returnIntent
      ? await db.get(
          "migration:history",
          operation.returnIntent.priorOperationId,
        )
      : latest;
    if (
      !prior ||
      prior.did !== operation.did ||
      prior.phase !== "complete" ||
      prior.sourcePdsId !== target.id ||
      latest?.id !== prior.id ||
      prior.sourcePdsUrl !== target.url ||
      prior.sourcePdsDid !== target.did ||
      (placement && prior.sourcePdsRevision !== target.revision) ||
      prior.retainedSource?.activated !== false ||
      typeof prior.retainedSource.repoCommit !== "string" ||
      typeof prior.sourceSigningKey !== "string"
    )
      throw error(
        "TargetAccountExists",
        "The target already contains this DID",
        409,
      );
    const actor = await probeTarget(operation, target);
    const status = await userCall(
      operation.did,
      target,
      "com.atproto.server.checkAccountStatus",
    );
    const credentials = await userCall(
      operation.did,
      target,
      "com.atproto.identity.getRecommendedDidCredentials",
    );
    const baseline = {
      priorOperationId: prior.id,
      targetPdsId: target.id,
      targetPdsUrl: target.url,
      targetPdsDid: target.did,
      ...(placement ? { targetPdsRevision: target.revision } : {}),
      repoCommit: prior.retainedSource.repoCommit,
      signingKey: prior.sourceSigningKey,
      // The retained host's own KEM key is named by the return move; absent
      // when it holds none. Its previous document's key is never reused.
      ...(credentials.verificationMethods?.atproto_kem === undefined
        ? {}
        : { kemKey: credentials.verificationMethods.atproto_kem }),
    };
    if (
      actor?.did !== operation.did ||
      actor.handle !== operation.handle ||
      status.activated !== false ||
      status.repoCommit !== baseline.repoCommit ||
      credentials.verificationMethods?.atproto !== baseline.signingKey ||
      credentials.verificationMethods?.atproto_kem !== baseline.kemKey ||
      (operation.returnIntent &&
        JSON.stringify(operation.returnIntent) !== JSON.stringify(baseline))
    )
      throw error(
        "TargetAccountExists",
        "The retained target no longer matches its saved baseline",
        409,
      );
    if (!operation.returnIntent)
      operation = await journal(operation, {
        phase: "return-pending",
        returnIntent: baseline,
      });
    return operation;
  };
  const createTarget = (operation, target) =>
    ownership.dispatch(
      {
        step: `create-target:${operation.plcOpCid}`,
        target: target.url,
        method: "com.atproto.server.createAccount",
        intent: {
          did: operation.did,
          handle: operation.handle,
          plcOp: operation.plcOp,
        },
        authorizeAttempt: authorizeRegistryAttempt(
          db,
          placement,
          registryVerifier,
          target,
        ),
      },
      {
        project: (outcome) => outcome,
        resume: (outcome) => {
          if (!["created", "plc-published-actor-absent"].includes(outcome))
            throw error(
              "OperationRecoveryRequired",
              "The saved target outcome requires operator inspection",
              409,
            );
          return outcome;
        },
        send: async () => {
          await pdsXrpc(target, "com.atproto.server.createAccount", {
            did: operation.did,
            handle: operation.handle,
            plcOp: operation.plcOp,
          });
          return "created";
        },
        observe: async () => {
          const actor = await probeTarget(operation, target);
          const head = (
            await cidForCbor(await accounts.plcClient.getLastOp(operation.did))
          ).toString();
          if (head === operation.plcOpCid) {
            if (!actor)
              return { state: "partial", result: "plc-published-actor-absent" };
            return {
              state:
                actor.did === operation.did && actor.handle === operation.handle
                  ? "applied"
                  : "diverged",
              result: "created",
            };
          }
          return {
            state:
              head === operation.plcOp.prev && !actor
                ? "unapplied"
                : "diverged",
          };
        },
      },
    );
  const importSnapshotRepository = async (operation, target) => {
    const repo = await db.get("migration:snapshots", `${operation.id}/repo`);
    if (!repo)
      throw error(
        "MissingSnapshot",
        "The durable source snapshot is missing",
        409,
      );
    if (
      operation.returnIntent &&
      (!operation.snapshot.importRoot || !operation.returnIntent.repoCommit)
    )
      throw error(
        "OperationRecoveryRequired",
        "The verified return roots are unavailable",
        409,
      );
    if (!operation.targetBeforeImport)
      operation = await journal(operation, {
        targetBeforeImport: await userCall(
          operation.did,
          target,
          "com.atproto.server.checkAccountStatus",
        ),
      });
    const qualifyRetainedImport = async () => {
      if (operation.returnIntent) {
        const saved = await read(operation.did);
        const actor = await probeTarget(operation, target);
        const status = await userCall(
          operation.did,
          target,
          "com.atproto.server.checkAccountStatus",
        );
        const credentials = await userCall(
          operation.did,
          target,
          "com.atproto.identity.getRecommendedDidCredentials",
        );
        const head = String(
          await cidForCbor(await accounts.plcClient.getLastOp(operation.did)),
        );
        const sourceStatus = await userCall(
          operation.did,
          await chooseSource(operation),
          "com.atproto.server.checkAccountStatus",
        );
        if (
          sourceStatus.activated !== false ||
          sourceStatus.repoCommit !== operation.snapshot.importRoot ||
          saved?.id !== operation.id ||
          saved.authorityOperationId !== ownership.currentClaim.operationId ||
          saved.plcOpCid !== operation.plcOpCid ||
          saved.snapshot?.importRoot !== operation.snapshot.importRoot ||
          JSON.stringify(saved.returnIntent) !==
            JSON.stringify(operation.returnIntent) ||
          !(await transfers.isOwner(transferOwner(operation))) ||
          head !== operation.plcOp.prev ||
          actor?.did !== operation.did ||
          actor.handle !== operation.handle ||
          status.activated !== false ||
          status.repoCommit !== operation.returnIntent.repoCommit ||
          credentials.verificationMethods?.atproto !==
            operation.returnIntent.signingKey ||
          credentials.verificationMethods?.atproto_kem !==
            operation.returnIntent.kemKey
        )
          throw error(
            "OperationRecoveryRequired",
            "The retained target or ownership changed before import",
            409,
          );
        const retained = await request(
          target,
          getUrl(target, "com.atproto.sync.getRepo", {
            did: operation.did,
          }),
          { headers: { authorization: basic(target) } },
        );
        await verifyRetainedRepositories({
          sourceCar: Buffer.from(repo.base64, "base64"),
          targetCar: retained.bytes,
          did: operation.did,
          sourceSigningKey: operation.sourceSigningKey,
          sourceRoot: operation.snapshot.importRoot,
          targetSigningKey: operation.returnIntent.signingKey,
          targetRoot: operation.returnIntent.repoCommit,
        });
      }
    };
    const reservation =
      placement && operation.returnIntent
        ? await placement.read(ownership.currentClaim)
        : undefined;
    await ownership.dispatch(
      {
        step: "import-repository",
        target: target.url,
        method: "com.atproto.repo.importRepo",
        intent: {
          did: operation.did,
          sourceCommit: operation.returnIntent
            ? operation.snapshot.importRoot
            : operation.snapshot.status.repoCommit,
          ...(operation.returnIntent
            ? { priorCommit: operation.returnIntent.repoCommit }
            : {}),
        },
        ...(operation.returnIntent
          ? { beforeFirst: qualifyRetainedImport }
          : {}),
        ...(placement &&
        operation.returnIntent &&
        reservation?.state !== "dispatched"
          ? {
              authorizeFirst: (claim, descriptor) =>
                placement.beginFirstDispatch(claim, reservation.id, descriptor),
            }
          : {}),
        ...(placement
          ? {
              authorizeAttempt: authorizeRegistryAttempt(
                db,
                placement,
                registryVerifier,
                target,
              ),
            }
          : {}),
      },
      {
        ...noExternalResult,
        send: async () => {
          await qualifyRetainedImport();
          await request(
            target,
            new URL("/xrpc/com.atproto.repo.importRepo", target.internalUrl),
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${await jwt(operation.did, target)}`,
                "content-type": "application/vnd.ipld.car",
              },
              body: Buffer.from(repo.base64, "base64"),
            },
            maxBytes,
            // The answer to an import is not the account's content.
            pdsFailures,
          );
        },
        observe: async () => {
          if (
            (
              await cidForCbor(
                await accounts.plcClient.getLastOp(operation.did),
              )
            ).toString() !==
            (operation.returnIntent ? operation.plcOp.prev : operation.plcOpCid)
          )
            return { state: "diverged" };
          const status = await userCall(
            operation.did,
            target,
            "com.atproto.server.checkAccountStatus",
          );
          if (operation.returnIntent) {
            const saved = await read(operation.did);
            const actor = await probeTarget(operation, target);
            const credentials = await userCall(
              operation.did,
              target,
              "com.atproto.identity.getRecommendedDidCredentials",
            );
            if (
              saved?.id !== operation.id ||
              saved.authorityOperationId !==
                ownership.currentClaim.operationId ||
              saved.plcOpCid !== operation.plcOpCid ||
              saved.snapshot?.importRoot !== operation.snapshot.importRoot ||
              JSON.stringify(saved.returnIntent) !==
                JSON.stringify(operation.returnIntent) ||
              !(await transfers.isOwner(transferOwner(operation))) ||
              actor?.did !== operation.did ||
              actor.handle !== operation.handle ||
              status.activated !== false ||
              credentials.verificationMethods?.atproto !==
                operation.returnIntent.signingKey ||
              credentials.verificationMethods?.atproto_kem !==
                operation.returnIntent.kemKey
            )
              return { state: "diverged" };
          }
          const appliedCommit = operation.returnIntent
            ? operation.snapshot.importRoot
            : operation.snapshot.status.repoCommit;
          const unappliedCommit = operation.returnIntent
            ? operation.returnIntent.repoCommit
            : operation.targetBeforeImport.repoCommit;
          let importState = "diverged";
          if (status.repoCommit === appliedCommit) importState = "applied";
          else if (status.repoCommit === unappliedCommit)
            importState = "unapplied";
          return {
            state: importState,
            result: {},
          };
        },
      },
    );
    if (operation.returnIntent) {
      const status = await userCall(
        operation.did,
        target,
        "com.atproto.server.checkAccountStatus",
      );
      const head = String(
        await cidForCbor(await accounts.plcClient.getLastOp(operation.did)),
      );
      if (
        status.activated !== false ||
        status.repoCommit !== operation.snapshot.importRoot ||
        head !== operation.plcOp.prev ||
        !(await transfers.isOwner(transferOwner(operation)))
      )
        throw error(
          "OperationRecoveryRequired",
          "The retained import was not observed under its predecessor",
          409,
        );
    }
    operation = await journal(operation, { phase: "repo-imported" });
    return operation;
  };
  const verifyImportedSnapshot = async (operation, target) => {
    if (
      (
        await cidForCbor(await accounts.plcClient.getLastOp(operation.did))
      ).toString() !== operation.plcOpCid
    )
      throw error(
        "IdentityChanged",
        "PLC changed before target recovery verification",
        409,
      );
    const source = await db.get("migration:snapshots", `${operation.id}/repo`);
    if (!source)
      throw error(
        "MissingSnapshot",
        "The saved source repository is missing",
        409,
      );
    const targetRepo = await request(
      target,
      getUrl(target, "com.atproto.sync.getRepo", { did: operation.did }),
      { headers: { authorization: basic(target) } },
    );
    if (typeof operation.sourceSigningKey !== "string")
      throw error(
        "OperationRecoveryRequired",
        "The original source signing key is unavailable; operator inspection is required",
        409,
      );
    const verified = await verifyRepositorySnapshot({
      sourceSigningKey: operation.sourceSigningKey,
      sourceCar: Buffer.from(source.base64, "base64"),
      targetCar: targetRepo.bytes,
      did: operation.did,
      sourceCommit: operation.snapshot.status.repoCommit,
      targetSigningKey: operation.signingKey,
    });
    if (!operation.returnIntent)
      for (const cid of operation.snapshot.blobs) {
        const expected = await db.get(
          "migration:snapshots",
          `${operation.id}/blob/${cid}`,
        );
        if (!expected)
          throw error("MissingSnapshot", "A saved blob is missing", 409);
        const observed = await request(
          target,
          getUrl(target, "com.atproto.sync.getBlob", {
            did: operation.did,
            cid,
          }),
          { headers: { authorization: basic(target) } },
        );
        if (!observed.bytes.equals(Buffer.from(expected.base64, "base64")))
          throw error(
            "BlobIntegrityError",
            "A target blob differs from the saved snapshot",
            409,
          );
      }
    const targetSpaces = await verifyImportedSpaces(operation, target);
    return { ...verified, targetSpaces };
  };
  const readSnap = async (op, path) => {
    const saved = await db.get("migration:snapshots", `${op.id}/${path}`);
    if (!saved) throw error("MissingSnapshot", `Missing snapshot ${path}`, 409);
    return { ...saved, bytes: Buffer.from(saved.base64, "base64") };
  };
  const verifyImportedSpaceBlobs = async (op, target) => {
    for (const { cid, space } of op.snapshot?.spaceBlobs ?? []) {
      const exp = await readSnap(op, `blob/${cid}`);
      const obs = await reqSpace(
        target,
        "com.atproto.space.getBlob",
        { space, repo: op.did, cid },
        op.did,
      );
      if (!obs.bytes.equals(exp.bytes))
        throw error(
          "BlobIntegrityError",
          "A target Space blob differs from the saved snapshot",
          409,
        );
    }
  };
  const verifyImportedSpaces = async (op, target) => {
    const manifest = op.snapshot?.spaces ?? [];
    if (!manifest.length) return new Map();
    const { supported, spaces } = await listSourceSpaces(op.did, target);
    if (!supported)
      throw error(
        "OperationRecoveryRequired",
        "Target did not report Spaces",
        409,
      );
    const byUri = new Map(spaces.map((s) => [s.space, s]));
    for (const item of manifest) {
      if (!byUri.has(item.space))
        throw error(
          "OperationRecoveryRequired",
          "Expected Space missing on target",
          409,
        );
      if (item.isAuthority) {
        const exp = await readSnap(op, `space-meta/${item.key}`);
        const obs = await reqSpace(
          target,
          "com.atproto.space.exportSpaceMeta",
          { space: item.space },
          op.did,
        );
        await verifySpaceMetaMatches({
          sourceStar: exp.bytes,
          targetStar: obs.bytes,
          expectedSpace: item.space,
        });
      }
      if (item.hasRepo) {
        const exp = await readSnap(op, `space-repo/${item.key}`);
        const obs = await reqSpace(
          target,
          "com.atproto.space.getRepo",
          { space: item.space, repo: op.did },
          op.did,
        );
        await verifySpaceRepoMatches({
          sourceStar: exp.bytes,
          targetStar: obs.bytes,
          expectedSpace: item.space,
          expectedRepo: op.did,
        });
      }
    }
    await verifyImportedSpaceBlobs(op, target);
    return byUri;
  };
  const spaceGuard = (op, target) => ({
    ...(op.returnIntent
      ? { beforeFirst: () => qualifyRetainedBlobStaging(op, target) }
      : {}),
    ...(placement
      ? {
          authorizeAttempt: authorizeRegistryAttempt(
            db,
            placement,
            registryVerifier,
            target,
          ),
        }
      : {}),
  });
  const spacePreconditionsOk = async (op, target) => {
    const head = (
      await cidForCbor(await accounts.plcClient.getLastOp(op.did))
    ).toString();
    if (head !== (op.returnIntent ? op.plcOp.prev : op.plcOpCid)) return false;
    if (!op.returnIntent) return true;
    try {
      await qualifyRetainedBlobStaging(op, target);
      return true;
    } catch {
      return false;
    }
  };
  const postSpace = async (op, target, method, contentType, bytes) => {
    if (op.returnIntent) await qualifyRetainedBlobStaging(op, target);
    const headers = {
      ...(await bearerAuth(op.did, target)),
      "content-type": contentType,
    };
    await ownership.assertActive();
    return requestMetadata(
      target,
      new URL(`/xrpc/${method}`, target.internalUrl),
      { method: "POST", headers, body: bytes },
    );
  };
  const observeSpaceStar = async (op, target, spec, item, saved) => {
    if (!(await spacePreconditionsOk(op, target))) return { state: "diverged" };
    try {
      const obs = await reqSpace(
        target,
        spec.read,
        spec.params(item, op.did),
        op.did,
      );
      await spec.verify(saved.bytes, obs.bytes, item.space, op.did);
      return { state: "applied", result: {} };
    } catch (e) {
      if (isSpaceAbsent(e)) return { state: "unapplied" };
      if (e?.error === "OperationRecoveryRequired")
        return { state: "diverged" };
      throw e;
    }
  };
  const importSpaceStars = async (op, target, spec) => {
    const done = new Set(op[spec.field] ?? []);
    for (const item of op.snapshot?.spaces ?? []) {
      if (!item[spec.flag] || done.has(item.key)) continue;
      const saved = await readSnap(op, `${spec.prefix}/${item.key}`);
      await ownership.dispatch(
        {
          step: `${spec.step}:${item.key}`,
          target: target.url,
          method: spec.imp,
          intent: { did: op.did, spaceKey: item.key },
          ...spaceGuard(op, target),
        },
        {
          ...noExternalResult,
          send: () =>
            postSpace(
              op,
              target,
              spec.imp,
              "application/vnd.dasl.star",
              saved.bytes,
            ),
          observe: () => observeSpaceStar(op, target, spec, item, saved),
        },
      );
      done.add(item.key);
      op = await journal(op, { [spec.field]: [...done] });
    }
    return op;
  };
  const uploadSpaceBlob = async (op, target, cid, blob) => {
    const res = await postSpace(
      op,
      target,
      "com.atproto.repo.uploadBlob",
      blob.type,
      blob.bytes,
    );
    if (JSON.parse(res.bytes.toString()).blob?.ref?.$link !== cid)
      throw error(
        "BlobIntegrityError",
        "The target returned a different blob CID",
        409,
      );
  };
  const observeSpaceBlob = async (op, target, space, cid, blob) => {
    if (!(await spacePreconditionsOk(op, target))) return { state: "diverged" };
    try {
      const obs = await reqSpace(
        target,
        "com.atproto.space.getBlob",
        { space, repo: op.did, cid },
        op.did,
      );
      return {
        state: obs.bytes.equals(blob.bytes) ? "applied" : "diverged",
        result: {},
      };
    } catch (e) {
      if (isStockBlobAbsent(e) || isSpaceAbsent(e))
        return { state: "unapplied" };
      throw e;
    }
  };
  const importSnapshotSpaceBlobs = async (op, target) => {
    const done = new Set(op.importedSpaceBlobs ?? []);
    for (const { cid, space } of op.snapshot?.spaceBlobs ?? []) {
      if (done.has(cid)) continue;
      const blob = await readSnap(op, `blob/${cid}`);
      await ownership.dispatch(
        {
          step: `import-space-blob:${cid}`,
          target: target.url,
          method: "com.atproto.repo.uploadBlob",
          intent: { did: op.did, cid },
          ...spaceGuard(op, target),
        },
        {
          ...noExternalResult,
          send: () => uploadSpaceBlob(op, target, cid, blob),
          observe: () => observeSpaceBlob(op, target, space, cid, blob),
        },
      );
      done.add(cid);
      op = await journal(op, { importedSpaceBlobs: [...done] });
    }
    return op;
  };
  const importSnapshotSpaces = async (op, target) => {
    op = await importSpaceStars(op, target, {
      flag: "isAuthority",
      prefix: "space-meta",
      step: "import-space-meta",
      field: "importedSpaceMeta",
      imp: "com.atproto.space.importSpaceMeta",
      read: "com.atproto.space.exportSpaceMeta",
      params: (i) => ({ space: i.space }),
      verify: (sourceStar, targetStar, expectedSpace) =>
        verifySpaceMetaMatches({ sourceStar, targetStar, expectedSpace }),
    });
    op = await importSpaceStars(op, target, {
      flag: "hasRepo",
      prefix: "space-repo",
      step: "import-space-repo",
      field: "importedSpaceRepos",
      imp: "com.atproto.space.importRepo",
      read: "com.atproto.space.getRepo",
      params: (i, did) => ({ space: i.space, repo: did }),
      verify: (sourceStar, targetStar, expectedSpace, expectedRepo) =>
        verifySpaceRepoMatches({
          sourceStar,
          targetStar,
          expectedSpace,
          expectedRepo,
        }),
    });
    return importSnapshotSpaceBlobs(op, target);
  };
  const findManagedNotifyHost = async (rawEndpoint) => {
    const origin = canonicalOrigin(rawEndpoint);
    if (!origin || !placement?.associatedResources) return null;
    const hosts = await placement.associatedResources();
    return hosts.find((host) => canonicalOrigin(host.url) === origin) ?? null;
  };
  const notifyOneMemberSpace = async (op, target, item, entry) => {
    const dataB64 = spaceDataBase64(entry?.data);
    if (!entry?.repoRev || !dataB64) throw new Error("MissingTargetState");
    const { spaceDid } = SpaceRef.parse(item.space);
    const authRes = await requestMetadata(
      target,
      getUrl(target, "com.atproto.server.getServiceAuth", {
        aud: spaceHostAud(spaceDid),
        lxm: "com.atproto.space.notifyRepoUpdate",
      }),
      { headers: await bearerAuth(op.did, target) },
    );
    const token = JSON.parse(authRes.bytes.toString())?.token;
    if (typeof token !== "string" || !token)
      throw new Error("MissingServiceAuth");
    const doc = await accounts.plcClient.getDocument?.(spaceDid);
    const svc = doc?.service?.find(
      (s) => s.id === "#atproto_pds" || s.type === "AtprotoPersonalDataServer",
    );
    const init = {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        space: item.space,
        repo: op.did,
        repoRev: entry.repoRev,
        data: { $bytes: dataB64 },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    };
    const managed = await findManagedNotifyHost(svc?.serviceEndpoint);
    let res;
    if (managed) {
      res = await fetchPds(
        managed,
        new URL(
          "/xrpc/com.atproto.space.notifyRepoUpdate",
          managed.internalUrl,
        ),
        init,
        METADATA_LIMIT,
      );
    } else {
      const targetEndpoint = await safeNotifyOrigin(
        svc?.serviceEndpoint,
        !spaceNotifyTransport,
      );
      const notifyUrl = new URL(
        "/xrpc/com.atproto.space.notifyRepoUpdate",
        targetEndpoint.origin,
      );
      res = spaceNotifyTransport
        ? await spaceNotifyTransport(notifyUrl.toString(), init)
        : await postPinnedNotify(notifyUrl, targetEndpoint, init);
    }
    if (!res.ok) throw new Error("NotifyFailed");
  };
  const notifyMemberSpaceAuthorities = async (op, target, targetSpaces) => {
    const members = (op.snapshot?.spaces ?? []).filter(
      (s) => !s.isAuthority && s.hasRepo,
    );
    if (!members.length) return;
    for (const item of members) {
      try {
        await notifyOneMemberSpace(
          op,
          target,
          item,
          targetSpaces?.get(item.space),
        );
      } catch {
        const ev = {
          event: "migration.space_notify_failed",
          operationId: op.id,
          code: "SpacesNotifyRepoUpdateFailed",
          spaceKey: item.key,
        };
        if (onSpaceNotifyWarning) onSpaceNotifyWarning(ev);
        else console.warn(JSON.stringify(ev));
      }
    }
  };
  const assertImportComplete = (operation, status) => {
    if (
      status.indexedRecords !== operation.snapshot.status.indexedRecords ||
      status.expectedBlobs > status.importedBlobs ||
      status.importedBlobs < operation.snapshot.blobs.length
    )
      throw error(
        "IncompleteImport",
        "The target repository or blob index is incomplete",
        409,
      );
  };
  const qualifyRetainedBlobStaging = async (
    operation,
    target,
    expectedHead = "predecessor",
    requireComplete = false,
  ) => {
    const saved = await read(operation.did);
    const status = await userCall(
      operation.did,
      target,
      "com.atproto.server.checkAccountStatus",
    );
    if (requireComplete) assertImportComplete(operation, status);
    const head = String(
      await cidForCbor(await accounts.plcClient.getLastOp(operation.did)),
    );
    const reservation = placement
      ? await placement.read(ownership.currentClaim)
      : undefined;
    if (
      saved?.id !== operation.id ||
      saved.authorityOperationId !== ownership.currentClaim.operationId ||
      saved.plcOpCid !== operation.plcOpCid ||
      String(await cidForCbor(operation.plcOp)) !== operation.plcOpCid ||
      saved.snapshot?.importRoot !== operation.snapshot.importRoot ||
      JSON.stringify(saved.returnIntent) !==
        JSON.stringify(operation.returnIntent) ||
      !(await transfers.isOwner(transferOwner(operation))) ||
      !(
        expectedHead === "either"
          ? [operation.plcOp.prev, operation.plcOpCid]
          : [
              expectedHead === "published"
                ? operation.plcOpCid
                : operation.plcOp.prev,
            ]
      ).includes(head) ||
      status.activated !== false ||
      status.repoCommit !== operation.snapshot.importRoot ||
      (placement &&
        (!reservation ||
          reservation.state !== "dispatched" ||
          reservation.operation_id !== ownership.currentClaim.operationId ||
          reservation.host_id !== operation.targetPdsId ||
          reservation.revision !== target.revision ||
          reservation.target !== target.internalUrl))
    )
      throw error(
        "OperationRecoveryRequired",
        "Retained blob staging authority changed",
        409,
      );
    await ownership.assertActive();
  };
  /** The code that a failed step leaves in the journal. An administrator's move
   * keeps it honest: a name that `STOPPED_MOVE` explains is never a PDS's. */
  const savedCode = (operation, failure) => {
    const code = failure.error ?? failure.name;
    if (operation.authorization?.kind !== "admin") return code;
    if (overruns.has(failure)) return "MigrationLimitExceeded";
    return pdsFailures.has(failure) && isStopCode(code)
      ? "UpstreamError"
      : code;
  };
  const resume = async (initial) => {
    let operation = initial;
    const source = await chooseSource(operation);
    const reservation = await placement.read(ownership.currentClaim);
    const target = await chooseTarget(
      operation.targetPdsId,
      reservation?.revision,
    );
    const before = (phase) =>
      PHASES.indexOf(operation.phase) < PHASES.indexOf(phase);
    try {
      if (operation.placementRefused)
        throw error(
          "PdsLifecycleIneligible",
          "The saved destination cannot accept a new migration",
          409,
        );
      if (!operation.plcOp && reservation?.state !== "dispatched") {
        if (!reservation)
          throw error(
            "OperationRecoveryRequired",
            "The saved destination reservation is unavailable",
            409,
          );
        const result = await db.transact(async () => {
          const disposition = await placement.preflight(
            ownership.currentClaim,
            reservation.id,
          );
          if (disposition === "refused")
            operation = await journal(operation, { placementRefused: true });
          return disposition;
        });
        if (result === "released")
          throw error(
            "OperationNoLongerPending",
            "The saved destination reservation was released",
            409,
          );
        if (result === "prior-dispatch")
          throw error(
            "OperationRecoveryRequired",
            "A destination request may already have started",
            409,
          );
        if (result === "refused")
          throw error(
            "PdsLifecycleIneligible",
            "The saved destination cannot accept a new migration",
            409,
          );
        const targetExists = await ownership.dispatch(
          {
            step: "probe-target",
            target: target.url,
            method: "com.atproto.admin.getAccountInfo",
            intent: { did: operation.did },
            authorizeAttempt: authorizeRegistryAttempt(
              db,
              placement,
              registryVerifier,
              target,
            ),
            authorizeFirst: (claim, descriptor) =>
              db.transact(async () => {
                const outcome = await placement.beginTargetRead(
                  claim,
                  reservation.id,
                  descriptor,
                );
                // A prior source action may have run before a retry reached this
                // read. Keep the transfer claim until those obligations are settled.
                if (outcome.kind === "refused")
                  operation = await journal(operation, {
                    placementRefused: true,
                  });
                return outcome;
              }),
          },
          {
            send: async () => Boolean(await probeTarget(operation, target)),
            project: (value) => value,
            resume: (value) => {
              if (typeof value !== "boolean")
                throw error(
                  "OperationRecoveryRequired",
                  "The saved target observation is invalid",
                  409,
                );
              return value;
            },
            observe: async () => ({ state: "replay-safe" }),
          },
        );
        if (targetExists || operation.returnIntent)
          operation = await retainReturnIntent(operation, target);
      }
      if (operation.plcOp) {
        const head = (
          await cidForCbor(await accounts.plcClient.getLastOp(operation.did))
        ).toString();
        let permitted;
        if (!operation.returnIntent)
          permitted = before("target-created")
            ? [operation.plcOp.prev, operation.plcOpCid]
            : [operation.plcOpCid];
        else if (operation.retainedPublicationCid)
          permitted = [operation.plcOpCid];
        else
          permitted = before("blobs-imported")
            ? [operation.plcOp.prev]
            : [operation.plcOp.prev, operation.plcOpCid];
        if (!permitted.includes(head))
          throw error(
            "IdentityChanged",
            "PLC authority changed during migration; operator reconciliation is required",
            409,
          );
      }
      if (before("source-frozen")) {
        // Reject lost authority or a malformed supplied operation before touching
        // source availability. The signed update is journaled before any cutover.
        if (!operation.plcOp)
          operation = await journal(await prepareOperation(operation, target));
        await setActive(operation.did, source, false, "source-freeze");
        await db.transact(async () => {
          await accounts.save({
            ...(await accounts.get(operation.did)),
            status: "deactivated",
          });
          await security.revokeAccount(operation.did, revocationOf(operation));
          operation = await journal(operation, { phase: "source-frozen" });
        });
      }
      if (before("snapshot-ready"))
        operation = await snapshot(operation, source);
      if (before("operation-ready"))
        operation = await journal(
          operation.plcOp
            ? operation
            : await prepareOperation(operation, target),
          { phase: "operation-ready" },
        );
      if (before("target-created")) {
        const stable = await userCall(
          operation.did,
          source,
          "com.atproto.server.checkAccountStatus",
        );
        if (
          stable.activated !== false ||
          stable.repoCommit !== operation.snapshot.status.repoCommit
        )
          throw error(
            "SourceChanged",
            "Source is active or changed after its snapshot; operator reconciliation is required",
            409,
          );
        const current = await accounts.plcClient.getLastOp(operation.did);
        const currentCid = (await cidForCbor(current)).toString();
        if (
          currentCid !== operation.plcOp.prev &&
          currentCid !== operation.plcOpCid
        )
          throw error(
            "IdentityChanged",
            "PLC changed after migration was prepared; operator reconciliation is required",
            409,
          );
        if (operation.returnIntent) {
          operation = await journal(operation, { phase: "target-created" });
        } else {
          const outcome = await createTarget(operation, target);
          if (outcome === "plc-published-actor-absent") {
            // This known partial result is classified only after operator-confirmed
            // isolation/drain. Extend exactly the retained PLC head, never a newer
            // unrelated operation, and retain the original signed history.
            const head = await accounts.plcClient.getLastOp(operation.did);
            if ((await cidForCbor(head)).toString() !== operation.plcOpCid)
              throw error(
                "IdentityChanged",
                "PLC changed before the recorded target repair",
                409,
              );
            const { signingKey: reservedKey } = await reserveKey(
              operation.did,
              target,
              operation.plcOpCid,
            );
            const repaired = await accounts.plcSigner.signManagedRepair(
              head,
              {
                repositoryKey: reservedKey,
                // Our own signed move names the destination's KEM key.
                kemKey: operation.plcOp.verificationMethods.atproto_kem,
              },
              (signed, facts, cid) =>
                authorizeSigned(operation, signed, facts, cid, {
                  previousPlcOps: [
                    ...(operation.previousPlcOps ?? []),
                    operation.plcOp,
                  ],
                  signingKey: reservedKey,
                }),
            );
            operation = await journal(operation, {
              previousPlcOps: [
                ...(operation.previousPlcOps ?? []),
                operation.plcOp,
              ],
              plcOp: repaired,
              plcOpCid: (await cidForCbor(repaired)).toString(),
              signingKey: reservedKey,
            });
            if ((await createTarget(operation, target)) !== "created")
              throw error(
                "OperationRecoveryRequired",
                "The repair itself requires a separately verified recovery",
                409,
              );
          }
          await accounts.observeCustody?.(operation.did);
          await setActive(operation.did, target, false, "target-freeze");
          operation = await journal(operation, { phase: "target-created" });
        }
      }
      if (before("repo-imported"))
        operation = await importSnapshotRepository(operation, target);
      if (before("blobs-imported")) {
        for (const cid of operation.snapshot.blobs) {
          if (operation.importedBlobs.includes(cid)) continue;
          const blob = await db.get(
            "migration:snapshots",
            `${operation.id}/blob/${cid}`,
          );
          if (!blob)
            throw error(
              "MissingSnapshot",
              "A durable blob snapshot is missing",
              409,
            );
          await ownership.dispatch(
            {
              step: `import-blob:${cid}`,
              target: target.url,
              method: "com.atproto.repo.uploadBlob",
              intent: { did: operation.did, cid },
              ...(operation.returnIntent
                ? {
                    beforeFirst: () =>
                      qualifyRetainedBlobStaging(operation, target),
                  }
                : {}),
              ...(placement
                ? {
                    authorizeAttempt: authorizeRegistryAttempt(
                      db,
                      placement,
                      registryVerifier,
                      target,
                    ),
                  }
                : {}),
            },
            {
              ...noExternalResult,
              send: async () => {
                if (operation.returnIntent)
                  await qualifyRetainedBlobStaging(operation, target);
                const token = await jwt(operation.did, target);
                await ownership.assertActive();
                const result = await requestMetadata(
                  target,
                  new URL(
                    "/xrpc/com.atproto.repo.uploadBlob",
                    target.internalUrl,
                  ),
                  {
                    method: "POST",
                    headers: {
                      authorization: `Bearer ${token}`,
                      "content-type": blob.type,
                    },
                    body: Buffer.from(blob.base64, "base64"),
                  },
                );
                const uploaded = JSON.parse(result.bytes.toString());
                if (uploaded.blob?.ref?.$link !== cid)
                  throw error(
                    "BlobIntegrityError",
                    "The target returned a different blob CID",
                    409,
                  );
              },
              observe: async () => {
                if (
                  (
                    await cidForCbor(
                      await accounts.plcClient.getLastOp(operation.did),
                    )
                  ).toString() !==
                  (operation.returnIntent
                    ? operation.plcOp.prev
                    : operation.plcOpCid)
                )
                  return { state: "diverged" };
                if (operation.returnIntent) {
                  try {
                    await qualifyRetainedBlobStaging(operation, target);
                  } catch {
                    return { state: "diverged" };
                  }
                }
                try {
                  const observed = await request(
                    target,
                    getUrl(target, "com.atproto.sync.getBlob", {
                      did: operation.did,
                      cid,
                    }),
                    { headers: { authorization: basic(target) } },
                  );
                  return {
                    state: observed.bytes.equals(
                      Buffer.from(blob.base64, "base64"),
                    )
                      ? "applied"
                      : "diverged",
                    result: {},
                  };
                } catch (error_) {
                  if (isStockBlobAbsent(error_)) return { state: "unapplied" };
                  throw error_;
                }
              },
            },
          );
          operation = await journal(operation, {
            importedBlobs: [...operation.importedBlobs, cid],
          });
        }
        operation = await importSnapshotSpaces(operation, target);
        operation = await journal(operation, { phase: "blobs-imported" });
      }
      const verifyPrepublication = async (
        expectedHead = "predecessor",
        requireComplete = false,
      ) => {
        const prior = await db.get(
          "migration:history",
          operation.returnIntent.priorOperationId,
        );
        const intent = operation.returnIntent;
        const latest = await latestDeparture(operation, target);
        const actor = await probeTarget(operation, target);
        const sourceStatus = await userCall(
          operation.did,
          source,
          "com.atproto.server.checkAccountStatus",
        );
        const credentials = await userCall(
          operation.did,
          target,
          "com.atproto.identity.getRecommendedDidCredentials",
        );
        if (
          prior?.phase !== "complete" ||
          prior.did !== operation.did ||
          prior.sourcePdsId !== target.id ||
          latest?.id !== prior.id ||
          prior.sourcePdsUrl !== target.url ||
          prior.sourcePdsDid !== target.did ||
          (placement && prior.sourcePdsRevision !== target.revision) ||
          prior.retainedSource?.activated !== false ||
          prior.retainedSource.repoCommit !== intent.repoCommit ||
          prior.sourceSigningKey !== intent.signingKey ||
          intent.targetPdsId !== target.id ||
          intent.targetPdsUrl !== target.url ||
          intent.targetPdsDid !== target.did ||
          (placement && intent.targetPdsRevision !== target.revision) ||
          actor?.did !== operation.did ||
          actor.handle !== operation.handle ||
          operation.signingKey !== intent.signingKey ||
          credentials.verificationMethods?.atproto !== intent.signingKey ||
          credentials.verificationMethods?.atproto_kem !== intent.kemKey ||
          sourceStatus.activated !== false ||
          sourceStatus.repoCommit !== operation.snapshot.status.repoCommit
        )
          throw error(
            "OperationRecoveryRequired",
            "Retained return publication preconditions changed",
            409,
          );
        const repo = await request(
          target,
          getUrl(target, "com.atproto.sync.getRepo", { did: operation.did }),
          { headers: { authorization: basic(target) } },
        );
        await verifyFrozenRepositoryRoot(
          repo.bytes,
          operation.did,
          operation.sourceSigningKey,
          operation.snapshot.importRoot,
        );
        await verifyImportedSpaces(operation, target);
        const finalSourceStatus = await userCall(
          operation.did,
          source,
          "com.atproto.server.checkAccountStatus",
        );
        if (
          finalSourceStatus.activated !== false ||
          finalSourceStatus.repoCommit !== operation.snapshot.status.repoCommit
        )
          throw error("SourceChanged", "The frozen source changed", 409);
        await qualifyRetainedBlobStaging(
          operation,
          target,
          expectedHead,
          requireComplete,
        );
      };
      if (operation.returnIntent && !operation.retainedPublicationCid) {
        await verifyPrepublication("either");
        await publishRetainedReturn({
          db,
          ownership,
          transfers,
          plcClient: accounts.plcClient,
          plcUrl: config.plcUrl,
          operation,
          verifyPrepublication,
        });
        operation = await journal(operation, {
          retainedPublicationCid: operation.plcOpCid,
        });
      }
      if (
        operation.returnIntent &&
        operation.retainedPublicationCid !== operation.plcOpCid
      )
        throw error(
          "OperationRecoveryRequired",
          "Retained publication checkpoint changed",
          409,
        );
      if (before("target-ready")) {
        const status = await userCall(
          operation.did,
          target,
          "com.atproto.server.checkAccountStatus",
        );
        assertImportComplete(operation, status);
        const sourceBeforeActivation = await userCall(
          operation.did,
          source,
          "com.atproto.server.checkAccountStatus",
        );
        if (
          sourceBeforeActivation.activated !== false ||
          sourceBeforeActivation.repoCommit !==
            operation.snapshot.status.repoCommit
        )
          throw error(
            "SourceChanged",
            "Source is active or changed before target activation; operator reconciliation is required",
            409,
          );
        const verifyAppliedActivation = async () => {
          const sourceStatus = await userCall(
            operation.did,
            source,
            "com.atproto.server.checkAccountStatus",
          );
          if (
            sourceStatus.activated !== false ||
            sourceStatus.repoCommit !== operation.snapshot.status.repoCommit ||
            !(await transfers.isOwner(transferOwner(operation)))
          )
            throw error(
              "OperationRecoveryRequired",
              "Return activation recovery preconditions changed",
              409,
            );
          const verified = await verifyImportedSnapshot(operation, target);
          const targetStatus = await userCall(
            operation.did,
            target,
            "com.atproto.server.checkAccountStatus",
          );
          if (
            !targetStatus.activated ||
            targetStatus.repoCommit !== verified.targetCommit
          )
            throw error(
              "OperationRecoveryRequired",
              "Return activation recovery target changed",
              409,
            );
          await ownership.assertActive();
        };
        await setActive(
          operation.did,
          target,
          true,
          "target-activate",
          operation.returnIntent
            ? async () => {
                await verifyPrepublication("published", true);
                await ownership.assertActive();
              }
            : undefined,
          operation.returnIntent ? verifyAppliedActivation : undefined,
        );
        if (operation.returnIntent) await verifyAppliedActivation();
        // importRepo preserves the old signed root. A normal empty write asks the
        // target PDS to produce a new commit under its new repository signing key.
        await ownership.dispatch(
          {
            step: "resign-imported-root",
            target: target.url,
            method: "com.atproto.repo.applyWrites",
            intent: { did: operation.did, writes: [] },
            authorizeAttempt: authorizeRegistryAttempt(
              db,
              placement,
              registryVerifier,
              target,
            ),
          },
          {
            ...noExternalResult,
            send: async () => {
              const verified = await verifyImportedSnapshot(operation, target);
              return userCall(
                operation.did,
                target,
                "com.atproto.repo.applyWrites",
                {
                  repo: operation.did,
                  writes: [],
                  validate: false,
                  swapCommit: verified.targetCommit,
                },
              );
            },
            observe: async () => {
              const verified = await verifyImportedSnapshot(operation, target);
              const observed = await userCall(
                operation.did,
                target,
                "com.atproto.server.checkAccountStatus",
              );
              if (
                !observed.validDid ||
                !observed.activated ||
                observed.repoCommit !== verified.targetCommit
              )
                return { state: "diverged" };
              if (verified.targetSignatureValid)
                return { state: "applied", result: {} };
              // After verified drain, another empty mutation preserves the verified
              // record inventory. swapCommit rejects a changed root between
              // observation and write. A new signed commit/revision may be created.
              return { state: "replay-safe" };
            },
          },
        );
        const ready = await userCall(
          operation.did,
          target,
          "com.atproto.server.checkAccountStatus",
        );
        const verified = await verifyImportedSnapshot(operation, target);
        if (
          !ready.validDid ||
          !ready.activated ||
          !verified.targetSignatureValid ||
          ready.repoCommit !== verified.targetCommit
        )
          throw error(
            "TargetNotReady",
            "Target identity, activation or signed repository is not ready",
            409,
          );
        operation = await journal(operation, {
          phase: "target-ready",
          targetStatus: ready,
        });
      }
      if (before("complete")) {
        const latest = (
          await cidForCbor(await accounts.plcClient.getLastOp(operation.did))
        ).toString();
        if (latest !== operation.plcOpCid)
          throw error(
            "IdentityChanged",
            "PLC changed before local mapping commit",
            409,
          );
        const targetStatus = await userCall(
          operation.did,
          target,
          "com.atproto.server.checkAccountStatus",
        );
        const verified = await verifyImportedSnapshot(operation, target);
        if (
          !targetStatus.activated ||
          !targetStatus.validDid ||
          !verified.targetSignatureValid ||
          targetStatus.repoCommit !== verified.targetCommit
        )
          throw error(
            "TargetNotReady",
            "Target identity, activation or signed repository is not ready",
            409,
          );
        const stable = await userCall(
          operation.did,
          source,
          "com.atproto.server.checkAccountStatus",
        );
        if (
          stable.activated !== false ||
          stable.repoCommit !== operation.snapshot.status.repoCommit
        )
          throw error(
            "SourceChanged",
            "Source is active or changed during cutover; source data was retained for reconciliation",
            409,
          );
        // Source remains deactivated, including on retried completion.
        await setActive(operation.did, source, false, "source-retain");
        const retained = await userCall(
          operation.did,
          source,
          "com.atproto.server.checkAccountStatus",
        );
        if (
          retained.activated !== false ||
          retained.repoCommit !== operation.snapshot.status.repoCommit
        )
          throw error(
            "SourceChanged",
            "The retained source is not inactive at the saved repository head; operator reconciliation is required",
            409,
          );
        const finalTarget = await userCall(
          operation.did,
          target,
          "com.atproto.server.checkAccountStatus",
        );
        if (
          !finalTarget.activated ||
          !finalTarget.validDid ||
          finalTarget.repoCommit !== verified.targetCommit
        )
          throw error(
            "TargetNotReady",
            "Target changed after repository verification",
            409,
          );
        if (
          String(
            await cidForCbor(await accounts.plcClient.getLastOp(operation.did)),
          ) !== operation.plcOpCid
        )
          throw error(
            "IdentityChanged",
            "PLC changed before local mapping commit",
            409,
          );
        // Audit I/O is deliberately outside the authority transaction. The
        // signed intent and all local ownership fences are rechecked inside it.
        const observation = operation.returnIntent
          ? await readCustodyObservation(
              accounts.plcClient,
              operation.did,
              ownership.currentClaim.operationId,
            )
          : null;
        if (observation) {
          const head = observation.entries.find(
            (entry) =>
              entry.cid === observation.snapshot.headCid && !entry.nullified,
          );
          const signed = operation.plcOp;
          const { sig: _signature, ...facts } = signed;
          if (
            observation.did !== operation.did ||
            observation.snapshot.headCid !== operation.plcOpCid ||
            operation.retainedPublicationCid !== operation.plcOpCid ||
            String(await cidForCbor(signed)) !== operation.plcOpCid ||
            !head ||
            requestDigest(head.operation) !== requestDigest(facts) ||
            head.operation.verificationMethods?.atproto !==
              operation.returnIntent.signingKey ||
            head.operation.services?.atproto_pds?.endpoint !==
              (operation.targetPlcEndpoint ??
                operation.returnIntent.targetPdsUrl) ||
            requestDigest(head.operation.rotationKeys) !==
              requestDigest(signed.rotationKeys)
          )
            throw error(
              "IdentityChanged",
              "Canonical return custody differs from the signed intent",
              409,
            );
        }
        await db.transact(async () => {
          if (observation) {
            const claim = ownership.currentClaim;
            const saved = await db.get("migration:history", operation.id);
            const current = await read(operation.did);
            if (
              !claim ||
              claim.resource !== operation.did ||
              claim.kind !== "managed-migration" ||
              claim.operationId !== operation.authorityOperationId ||
              requestDigest(saved) !== requestDigest(operation) ||
              requestDigest(current) !== requestDigest(operation) ||
              !(await transfers.isOwner(transferOwner(operation)))
            )
              throw error(
                "OperationConflict",
                "Return completion ownership changed",
                409,
              );
            await ownership.assertActive();
            await custody.recordObservation(observation);
            // An exact historical retry must not silently complete against a
            // newer retained observation (recordObservation is idempotent).
            const inventory = await custody.getByDid(operation.did);
            if (inventory?.observation?.headCid !== operation.plcOpCid)
              throw error(
                "CustodyConflict",
                "A newer custody observation is retained",
                409,
              );
          }
          await security.revokeAccount(operation.did, revocationOf(operation));
          // A completed move reactivates the account, which cancels a
          // scheduled deletion.
          const { deleteAfter: _cancelled, ...row } = await accounts.get(
            operation.did,
          );
          await accounts.save({
            ...row,
            pdsId: target.id,
            pdsUrl: target.url,
            ...(reservation ? { pdsRevision: reservation.revision } : {}),
            status: "active",
            migratedAt: new Date().toISOString(),
          });
          operation = await journal(operation, {
            phase: "complete",
            completedAt: new Date(),
            retainedSource: {
              activated: false,
              repoCommit: retained.repoCommit,
            },
            lastError: null,
          });
          if (!(await transfers.release(transferOwner(operation))))
            throw error("OperationConflict", "Migration claim changed", 409);
          await onMoveCompleted?.(operation.did, target.id);
        });
        await notifyMemberSpaceAuthorities(
          operation,
          target,
          verified.targetSpaces,
        );
      }
      return {
        did: operation.did,
        handle: operation.handle,
        pdsId: target.id,
        pdsUrl: target.url,
        status: "complete",
        reauthenticationRequired: true,
      };
    } catch (error_) {
      // A signer callback may have committed exact bytes before return failed.
      // Read that committed journal rather than erasing it with our older object.
      const safeErrorPattern = /^[A-Za-z]\w{1,63}$/;
      const saved = savedCode(operation, error_);
      let candidateCode = "MigrationError";
      if (typeof saved === "string" && safeErrorPattern.test(saved)) {
        candidateCode = saved;
      } else if (
        typeof error_?.code === "string" &&
        safeErrorPattern.test(error_.code)
      ) {
        candidateCode = error_.code;
      }
      await journal(
        (await db.get("migration:history", operation.id)) ?? operation,
        {
          lastError: savedCode(operation, error_),
          lastErrorMessage: candidateCode,
        },
      );
      throw error_;
    }
  };
  const requestMigrationProof = async (principal, { pdsId }) => {
    const row = await requireOwner(principal);
    if (row.pdsId === pdsId)
      throw error("InvalidPds", "Choose another configured PDS");
    await assertEligibleTarget(pdsId);
    const saved = await read(row.did);
    if (!saved || ["complete", "refused"].includes(saved.phase)) {
      await assertOwnerMovableBlobs(principal, row);
      await assertMovableSpaces(row, pdsId);
    }
    return await security.requestMigrationProof(principal, { pdsId });
  };
  /** The one admission for a managed move. `authorize` runs inside the
   * admission transaction and returns the move's id and the authorization
   * fields for the journal's first record, or `{ failure }` to commit what it
   * counted and surface that failure. */
  const admit = async ({ row, target, sourceHost, authorize }) => {
    const admission = await db.transact(async () => {
      const authorization = await authorize();
      if (authorization.failure) return authorization;
      const initial = {
        id: authorization.id,
        did: row.did,
        handle: row.handle,
        sourcePdsId: row.pdsId,
        sourcePdsUrl: sourceHost.url,
        sourcePdsDid: sourceHost.did,
        ...(placement
          ? {
              sourcePdsRevision: row.pdsRevision,
              targetPlcEndpoint: registryPlcEndpoint(
                target.url,
                target.stagedIncomingMigration === true,
              ),
            }
          : {}),
        targetPdsId: target.id,
        phase: "authorized",
        ...authorization.fields,
        authorizedAt: new Date(),
        originalStatus: row.status,
      };
      if (!(await transfers.claim(transferOwner(initial))))
        throw error(
          "OperationConflict",
          "Another transfer already claims this DID",
          409,
        );
      let refused = false;
      if (placement) {
        try {
          await placement.reserve(
            ownership.currentClaim,
            "managed-migration",
            ownership.currentClaim.requestDigest,
            ["managed-migration:v1"],
            target.id,
          );
        } catch (error_) {
          if (error_.message !== "PdsLifecycleIneligible") throw error_;
          refused = true;
        }
      }
      if (refused) {
        initial.phase = "refused";
        initial.placementRefused = true;
      }
      await db.set("migration:operations", operationKey(row.did), initial);
      const saved = await journal(initial);
      if (refused && !(await transfers.release(transferOwner(initial))))
        throw error("OperationConflict", "Migration claim changed", 409);
      await ownership.checkpoint(
        "migration-admitted",
        { did: row.did, targetPdsId: target.id },
        !refused,
      );
      return { saved, refused };
    });
    if (admission.failure) throw admission.failure;
    if (admission.refused) throw destinationRefused();
    return await resume(admission.saved);
  };
  const destinationRefused = () =>
    error(
      "PdsLifecycleIneligible",
      "The destination cannot accept a new migration",
      409,
    );
  const assertEligibleTarget = async (pdsId) => {
    const target = await chooseTarget(pdsId);
    if (!(await placement.eligible(pdsId, target.revision)))
      throw destinationRefused();
  };
  const releaseUnadmitted = async (did) => {
    const saved = await read(did);
    if (
      (!saved || ["complete", "refused"].includes(saved.phase)) &&
      !(await ownership.pendingExternal(did))
    ) {
      // Only an acknowledged unbound key may have been allocated. No
      // migration journal or external uncertainty exists to retain.
      await ownership.checkpoint("migration-validation-failed", null, false);
    }
  };
  const managedAccount = async (did) => {
    const row = await accounts.get(did);
    if (!row || row.did !== did)
      throw error(
        "AuthorityNotManaged",
        "This entryway has no verified account authority for that DID",
        403,
      );
    return row;
  };
  const isDepartureHeld = async (did) => {
    if (typeof accounts.readCurrentDepartureHold !== "function")
      throw error(
        "PdsDrainConflict",
        "A drain move requires departure hold verification",
        409,
      );
    return Boolean(await accounts.readCurrentDepartureHold(did));
  };
  const planPriorMove = async ({
    did,
    transferId,
    prior,
    savedMove,
    refusal,
  }) => {
    if (!savedMove(prior))
      throw error(
        "OperationConflict",
        "The transfer id names a different move",
        409,
      );
    if (prior.phase === "complete") return { complete: prior };
    if (prior.phase === "refused") {
      if (prior.placementRefused === true) throw refusal.spent();
      throw error("OperationConflict", "The transfer id was already used", 409);
    }
    const current = await read(did);
    if (current?.id !== transferId)
      throw error("OperationConflict", "Saved migration changed", 409);
    await managedAccount(did);
    return { resume: current };
  };
  const isIneligibleAccount = async (row, { did, isSource, targetPdsId }) =>
    !isSource(row.pdsId) ||
    row.pdsId === targetPdsId ||
    row.status !== "active" ||
    isTakenDown(row) ||
    (await isDepartureHeld(did));
  /** Refuses a host-scoped `authority` unless it may make `change` to the
   * account and administers every host in `hostIds`. */
  const authorizeMove = async (authority, change, did, hostIds) => {
    const authorizeChange = hostCheckOf(authority, "authorizeChange");
    const authorizeHosts = hostCheckOf(authority, "authorizeHosts", "move");
    if (!authorizeChange) return;
    await db.transact(async () => {
      await authorizeChange(change, did, (await accounts.get(did))?.pdsId);
      await authorizeHosts(hostIds, "move");
    });
  };
  const hostsOf = ({ sourcePdsId, targetPdsId }) => [sourcePdsId, targetPdsId];
  /** What a move without the owner's proof, a drain's or an administrator's,
   * must do for this id. One id names one move for good: a replay answers that
   * move's saved outcome and never admits a second move. A caller that names
   * no `sourcePdsId` moves the account from wherever it is. A caller that names
   * `authorizedBy` is answered only for a saved move of that authorization.
   * `authorizeFor` (optional) throws unless the caller may move the account
   * between the given hosts. It is asked before anything is answered or resumed,
   * also for the hosts of a saved move, which can be others than those requested.
   * `refusal.account` makes the error for an account that may not move, and
   * `refusal.spent` the one for an id whose move the destination refused. */
  const planMove = async (
    { did, sourcePdsId, targetPdsId, transferId, authorizedBy, authorizeFor },
    refusal,
  ) => {
    const isSource = (pdsId) =>
      sourcePdsId === undefined || pdsId === sourcePdsId;
    await authorizeFor?.([targetPdsId]);
    const prior = await db.get("migration:history", transferId);
    if (prior?.did === did) await authorizeFor?.(hostsOf(prior));
    const savedMove = (saved) =>
      saved.did === did &&
      isSource(saved.sourcePdsId) &&
      saved.targetPdsId === targetPdsId &&
      (authorizedBy === undefined ||
        saved.authorization?.kind === authorizedBy);
    if (prior)
      return planPriorMove({ did, transferId, prior, savedMove, refusal });
    const current = await read(did);
    if (current && !["complete", "refused"].includes(current.phase))
      throw error(
        "OperationPending",
        "Another migration is pending for this account",
        409,
      );
    const row = await managedAccount(did);
    if (await isIneligibleAccount(row, { did, isSource, targetPdsId })) {
      // The account may have completed this very move since the history
      // was read.
      const saved = await db.get("migration:history", transferId);
      if (saved?.phase === "complete" && savedMove(saved)) {
        await authorizeFor?.(hostsOf(saved));
        return { complete: saved };
      }
      throw refusal.account(row);
    }
    return { admit: row };
  };
  const drainRefusal = {
    account: () =>
      error(
        "DrainAccountIneligible",
        "Only an active, unheld account on the drained host can be moved",
        409,
      ),
    spent: destinationRefused,
  };
  const sourceOf = (row) =>
    chooseSource({
      sourcePdsId: row.pdsId,
      sourcePdsRevision: row.pdsRevision,
      sourcePdsUrl: row.pdsUrl,
    });
  /** Starts or resumes the move `request` names and returns its saved journal.
   * The account rule is checked here, inside the serialized operation, and the
   * takedown again inside the admission transaction.
   * `authorize` receives the account's row inside the admission transaction,
   * before the journal's first record, and returns what that record keeps as
   * the move's authorization. It throws to refuse. A move that exists is
   * resumed or replayed without asking. */
  const performMove = (request, refusal, authorize) => {
    const { did, targetPdsId, transferId } = request;
    return serial(did, targetPdsId, async () => {
      try {
        const plan = await planMove(request, refusal);
        if (plan.complete) return plan.complete;
        if (plan.resume) await resume(plan.resume);
        else {
          const row = plan.admit;
          const savedReservation = await placement.read(ownership.currentClaim);
          const target = await chooseTarget(
            targetPdsId,
            savedReservation?.revision,
          );
          const sourceHost = await sourceOf(row);
          await admit({
            row,
            target,
            sourceHost,
            authorize: async () => {
              // The id was free when the plan was read; another account's
              // move may have taken it since.
              if (await db.get("migration:history", transferId))
                return {
                  failure: error(
                    "OperationConflict",
                    "The transfer id was already used",
                    409,
                  ),
                };
              const authorization = await authorize(row);
              // A takedown waits for no other operation on the account, so it
              // can have been set since the plan. The host asked about in
              // `authorize` comes first: only its operator may be told.
              if (isTakenDown(await managedAccount(did)))
                throw refusal.account(row);
              return { id: transferId, fields: { authorization } };
            },
          });
        }
        return await db.get("migration:history", transferId);
      } catch (error_) {
        await releaseUnadmitted(did);
        throw error_;
      }
    });
  };
  const uncheckedAccount = () =>
    error(
      "UpstreamUnavailable",
      "Entryway could not check the account's DID or its PDS, so nothing was moved. Try again later.",
      503,
    );
  /** The words of a refusal for a blob that a move cannot copy, for whoever
   * can act on it: an administrator or a drain, or the account's owner. */
  const blobText = {
    limit: (audience, count) =>
      audience === "owner"
        ? `The account has ${count} blobs (images and other files), and a move may copy ${maxBlobs}. Nothing was changed and no code was used up. Delete posts with images or files until it has fewer, or ask whoever runs this service to raise its limit. Then try again.`
        : `The account has ${count} blobs, and a move may copy ${maxBlobs}. Nothing was moved. To move it, ask whoever runs this Entryway to raise migrationMaxBlobs in the service configuration file of every node and to restart the nodes.`,
    unavailable: (audience, takenDown, missing) =>
      audience === "owner"
        ? `Your PDS does not hand out ${takenDown + missing} of the account's blobs (images and other files): ${takenDown} taken down, ${missing} missing. Nothing was changed and no code was used up. Delete the posts, or change the profile images, that use them, or ask whoever runs your PDS to restore them. Then try again.`
        : `The PDS does not hand out ${takenDown + missing} of the account's blobs: ${takenDown} taken down, ${missing} missing. Nothing was moved. Restore those that are taken down, or have the records that use the blobs deleted. Then start the move again.`,
  };
  /** Refuses an account with more blobs than a move may copy, which the move
   * itself finds only after it has deactivated the account. No method of the
   * PDS tells the size in bytes. */
  const assertBlobCount = async (row, audience) => {
    const source = await sourceOf(row);
    let expectedBlobs;
    try {
      ({ expectedBlobs } = await userCall(
        row.did,
        source,
        "com.atproto.server.checkAccountStatus",
      ));
    } catch {
      throw uncheckedAccount();
    }
    if (!Number.isSafeInteger(expectedBlobs)) throw uncheckedAccount();
    if (expectedBlobs > maxBlobs)
      throw error(
        "MigrationLimitExceeded",
        blobText.limit(audience, expectedBlobs),
        409,
      );
    return { source, expectedBlobs };
  };
  const inspectBlobBatch = async (
    did,
    pinned,
    cids,
    counts,
    maxListed,
    isDecided,
  ) => {
    for await (const cid of cids) {
      if (isDecided()) return;
      counts.listed += 1;
      if (counts.listed > maxListed) throw uncheckedAccount();
      const status = await contentTakedown.read(pinned, { did, cid });
      if (status === null) counts.missing += 1;
      else if (status.takedown.applied) counts.takenDown += 1;
      if (isDecided()) return;
    }
  };
  const checkBlobAvailability = async (
    did,
    source,
    cids,
    { isCounted = true, audience = "operator", maxListed = Infinity } = {},
  ) => {
    const pinned = await contentTakedown.target(source).catch(() => {
      throw uncheckedAccount();
    });
    const counts = { listed: 0, takenDown: 0, missing: 0 };
    const isDecided = () => !isCounted && counts.takenDown + counts.missing > 0;
    // The first that fails ends the list for the others.
    const inspected = await Promise.allSettled(
      Array.from({ length: BLOB_STATUS_READS }, () =>
        inspectBlobBatch(did, pinned, cids, counts, maxListed, isDecided),
      ),
    );
    if (!isDecided() && inspected.some(({ status }) => status === "rejected"))
      throw uncheckedAccount();
    if (counts.takenDown + counts.missing > 0)
      throw error(
        "MigrationBlobsUnavailable",
        blobText.unavailable(audience, counts.takenDown, counts.missing),
        409,
      );
  };
  /** Refuses an account whose blobs a move cannot copy: too many, or one that
   * the source lists and does not hand out. The move itself would find that
   * only after it has deactivated the account, and could not go on. With
   * `isCounted` the refusal says how many blobs there are, for a person who then
   * looks for them; without it the first one ends the check. `audience` is
   * `"owner"` for the account's owner, whose refusal says what an owner can do;
   * otherwise the refusal is for an administrator. */
  const assertMovableBlobs = async (
    row,
    { isCounted, audience = "operator" },
  ) => {
    const { source, expectedBlobs } = await assertBlobCount(row, audience);
    if (expectedBlobs === 0) return;
    await checkBlobAvailability(
      row.did,
      source,
      listSourceBlobs(row.did, source),
      { isCounted, audience, maxListed: maxBlobs },
    );
  };
  /** The check of a move that its owner is about to start, at the request for
   * the code and again before the code is used. Each run reads the source once
   * for every blob, so it is charged to the account first: a wrong code cannot
   * repeat it without end. A saved move is resumed without it. */
  const probeFreshTargetSpaces = async (target) => {
    let response;
    try {
      response = await fetchPds(
        target,
        getUrl(target, "com.atproto.space.listSpaces", { limit: "1" }),
        { method: "GET", signal: AbortSignal.timeout(15000) },
        65536,
      );
    } catch {
      throw uncheckedAccount();
    }
    if (response.status === 401) return;
    let body = {};
    try {
      body = JSON.parse(await response.text());
    } catch {
      // Non-JSON error body falls through to status check.
    }
    if (isSpaceEndpointAbsent({ status: response.status, ...body }))
      throw error(
        "SpacesMigrationUnsupported",
        "The destination PDS does not support Spaces migration",
        409,
      );
    throw uncheckedAccount();
  };
  const assertRetainedTargetSpaces = async (row, target, sourceSpaces) => {
    if (sourceSpaces.length) {
      const creds = await userCall(
        row.did,
        target,
        "com.atproto.identity.getRecommendedDidCredentials",
      ).catch(() => {
        throw uncheckedAccount();
      });
      if (!creds?.verificationMethods?.atproto_kem)
        throw error(
          "SpacesMigrationUnsupported",
          "The retained destination PDS does not hold a Spaces KEM key",
          409,
        );
    }
    const targetList = await listSourceSpaces(row.did, target).catch(() => {
      throw uncheckedAccount();
    });
    if (!targetList.supported) {
      if (sourceSpaces.length)
        throw error(
          "SpacesMigrationUnsupported",
          "The retained destination PDS does not support Spaces migration",
          409,
        );
      return;
    }
    const sourceUris = new Set(sourceSpaces.map((entry) => entry.space));
    for (const entry of targetList.spaces) {
      const isAuthority = SpaceRef.parse(entry.space).spaceDid === row.did;
      if (
        !sourceUris.has(entry.space) ||
        (!isAuthority && entry.spaceRev !== undefined)
      )
        throw error(
          "SpacesRetainedDivergence",
          "The retained destination holds an active Space absent from the current source",
          409,
        );
    }
  };
  const collectSpaceOnlyBlobs = async (did, source, spaces) => {
    const repoBlobs = new Set();
    const spaceOnlyBlobs = new Set();
    try {
      for await (const cid of listSourceBlobs(did, source)) repoBlobs.add(cid);
      for (const entry of spaces.filter((s) => s.repoRev !== undefined)) {
        addSpaceOnlyCids(
          repoBlobs,
          spaceOnlyBlobs,
          await listSpaceBlobs(did, source, entry.space),
        );
        if (repoBlobs.size + spaceOnlyBlobs.size > maxBlobs)
          throw error(
            "SpacesMigrationLimitExceeded",
            "Too many blobs across Spaces",
            413,
          );
      }
      return spaceOnlyBlobs;
    } catch (e) {
      if (e?.error === "SpacesMigrationLimitExceeded") throw e;
      throw uncheckedAccount();
    }
  };
  const assertMovableSpaces = async (
    row,
    targetPdsId,
    blobOptions = { isCounted: true, audience: "operator" },
  ) => {
    const source = await sourceOf(row);
    const { spaces } = await listSourceSpaces(row.did, source).catch(() => {
      throw uncheckedAccount();
    });
    if (!spaces.length) {
      const target = await chooseTarget(targetPdsId);
      if (await latestDeparture({ id: "", did: row.did }, target))
        await assertRetainedTargetSpaces(row, target, spaces);
      return;
    }
    if (spaces.length > maxSpaces)
      throw error(
        "SpacesMigrationLimitExceeded",
        `The account has ${spaces.length} Spaces, and a move may copy ${maxSpaces}`,
        413,
      );
    const spaceOnlyBlobs = await collectSpaceOnlyBlobs(row.did, source, spaces);
    if (spaceOnlyBlobs.size > 0)
      await checkBlobAvailability(
        row.did,
        source,
        spaceOnlyBlobs.values(),
        blobOptions,
      );
    const target = await chooseTarget(targetPdsId);
    const actor = await probeTarget({ did: row.did }, target).catch(() => {
      throw uncheckedAccount();
    });
    if (actor?.did === row.did)
      await assertRetainedTargetSpaces(row, target, spaces);
    else await probeFreshTargetSpaces(target);
  };
  const assertOwnerMovableBlobs = async (principal, row) => {
    await security.chargeBlobCheck(principal);
    await assertMovableBlobs(row, { isCounted: true, audience: "owner" });
  };
  /** Refuses a DID that is leaving Entryway, or that Entryway cannot sign for.
   * A failed read refuses as well: the drain worker goes on and retries, but
   * an administrator's request is made once. */
  const assertMovableIdentity = async (did) => {
    let departure;
    try {
      departure = await accounts.observeDeparture(did, {
        deferTransientHolds: true,
      });
    } catch (error_) {
      // Entryway's own refusal, such as another pending operation.
      if (error_ instanceof DomainError) throw error_;
      throw uncheckedAccount();
    }
    if (departure.kind === "deferred")
      throw error(
        "OperationPending",
        "A departure of this account is in progress",
        409,
      );
    if (["applied", "already-settled", "held"].includes(departure.kind))
      throw error(
        "AccountUnavailable",
        "Only an active, unheld account can be moved to another PDS",
        409,
      );
    let head;
    try {
      head = await accounts.plcClient.getLastOp(did);
    } catch (error_) {
      if (error_ instanceof DomainError) throw error_;
      throw uncheckedAccount();
    }
    if (
      head.type === "plc_tombstone" ||
      !plc
        .normalizeOp(head)
        .rotationKeys.includes(accounts.plcSigner.publicKey())
    )
      throw error(
        "AuthorityNotDelegated",
        "Entryway's key is not one of the DID's rotation keys, so Entryway cannot sign the move",
        409,
      );
  };
  /** What to tell an administrator whose move was admitted and then stopped.
   * The failure's own text can come from a PDS, and would read as if nothing
   * had been saved. A name that a PDS chose selects no text. */
  const stoppedMove = async (did, failure) => {
    // While another node works on the move, its open request is no uncertain
    // one. Only the ownership store says so, with a DomainError: a PDS can
    // choose the name of an HttpError.
    const isWorkedOn =
      failure instanceof DomainError && failure.code === "OperationPending";
    if (!isWorkedOn && (await ownership.pendingExternal(did)))
      return error(
        "OperationRecoveryRequired",
        "The move is saved, but the outcome of one of its requests is unknown. Authorize its recovery on the account's page; Entryway then goes on with the move.",
        409,
      );
    const code = overruns.has(failure)
      ? "MigrationLimitExceeded"
      : (failure?.error ?? failure?.code);
    if (isStopCode(code) && !pdsFailures.has(failure))
      return error(code, STOPPED_MOVE[code], 409);
    return error(
      "OperationPending",
      "The move is saved but not finished, and Entryway keeps trying. The account's page shows its phase and its last error. A move that has not started can be cancelled.",
      409,
    );
  };
  /** A saved move for administrators. The error's message is left out, and a
   * code is shown only when it looks like one, because a PDS can choose both. */
  const moveView = ({ lastError, authorization, ...operation }) => {
    const isCode = typeof lastError === "string" && errorCode.test(lastError);
    const shownCode = isCode ? lastError : "MoveFailed";
    return {
      transferId: operation.id,
      did: operation.did,
      phase: operation.phase,
      sourceHostId: operation.sourcePdsId,
      targetHostId: operation.targetPdsId,
      lastError: lastError ? shownCode : null,
      updatedAt: operation.updatedAt.getTime(),
      abandoned: operation.abandoned === true,
      authorizedBy: authorization?.kind ?? "owner",
    };
  };
  /** Whether the move saved under an id may be given up: it is still its
   * account's current move, under the authority operation `operationId`; it
   * has not ended; it signed nothing; its DID's transfer claim is its own;
   * and the account is on the source host with the status it had at
   * admission. The reservation and the attempts are the placement's to
   * judge. */
  const isUnstarted = async (move, current, account, operationId) =>
    current?.id === move.id &&
    current.authorityOperationId === operationId &&
    !["complete", "refused"].includes(move.phase) &&
    !move.plcOp &&
    account?.pdsId === move.sourcePdsId &&
    account.status === move.originalStatus &&
    (await transfers.isOwner(transferOwner(move)));
  /** The refusals that leave a move as it is: the ownership store would not
   * give its authority operation, or the placement found a trace of a request
   * to the destination. */
  const notAbandoned = (failure) =>
    [
      "OperationPending",
      "OperationConflict",
      "OperationNoLongerPending",
    ].includes(failure.code) || failure.message === "PdsPlacementConflict";
  const drainResult = (operation) => ({
    did: operation.did,
    transferId: operation.id,
    pdsId: operation.targetPdsId,
    status: "complete",
  });
  return {
    pendingRecovery: (did) => ownership.pendingExternal(did),
    requestMigration: requestMigrationProof,
    async resumeForBrowser(principal, { did, pdsId, operationId }) {
      if (typeof operationId !== "string" || !operationId)
        throw error("OperationConflict", "Saved migration changed", 409);
      return this.importAccount(principal, {
        did,
        pdsId,
        [browserSelection]: operationId,
      });
    },
    async importAccount(principal, input) {
      await requireOwner(principal, input.did);
      const current = await read(input.did);
      if (input[browserSelection] !== undefined)
        await assertRetrySelector(current, input);
      if (
        current &&
        current.targetPdsId === input.pdsId &&
        current.phase !== "refused"
      )
        await assertRetrySelector(current, input);
      return serial(input.did, input.pdsId, async () => {
        try {
          const row = await requireOwner(principal, input.did);
          let operation = await read(row.did);
          if (input[browserSelection] !== undefined)
            await assertRetrySelector(operation, input);
          const savedReservation = await placement.read(ownership.currentClaim);
          const target = await chooseTarget(
            input.pdsId,
            savedReservation?.revision,
          );
          if (operation && !["complete", "refused"].includes(operation.phase)) {
            await assertRetrySelector(operation, input);
            if (
              operation.targetPdsId !== target.id ||
              (input.plcOp &&
                JSON.stringify(input.plcOp) !==
                  JSON.stringify(operation.plcOp ?? operation.requestedPlcOp))
            )
              throw error(
                "OperationPending",
                "Retry the original migration target and signed operation",
                409,
              );
            return resume(operation);
          }
          if (row.pdsId === target.id) {
            if (operation?.phase === "complete")
              return {
                did: row.did,
                handle: row.handle,
                pdsId: row.pdsId,
                pdsUrl: row.pdsUrl,
                status: "complete",
                reauthenticationRequired: true,
              };
            throw error("InvalidPds", "Account is already on this PDS");
          }
          const sourceHost = await chooseSource({
            sourcePdsId: row.pdsId,
            sourcePdsRevision: row.pdsRevision,
            sourcePdsUrl: row.pdsUrl,
          });
          // Before the proof is used up, so that a refused owner can try
          // again with the same code.
          await assertOwnerMovableBlobs(principal, row);
          await assertMovableSpaces(row, target.id, {
            isCounted: true,
            audience: "owner",
          });
          return await admit({
            row,
            target,
            sourceHost,
            authorize: async () => {
              let proof;
              try {
                proof = await security.confirmMigrationProof(principal, {
                  pdsId: target.id,
                  token: input.token,
                });
              } catch (error_) {
                if (
                  [
                    "InvalidToken",
                    "ExpiredToken",
                    "RateLimitExceeded",
                  ].includes(error_.error ?? error_.code ?? error_.message)
                )
                  return { failure: error_ };
                throw error_;
              }
              if (typeof proof?.operationId !== "string" || !proof.operationId)
                throw error(
                  "InvalidToken",
                  "Migration proof has no operation binding",
                );
              return {
                id: proof.operationId,
                fields: { requestedPlcOp: input.plcOp },
              };
            },
          });
        } catch (error_) {
          await releaseUnadmitted(input.did);
          throw error_;
        }
      });
    },
    /** Starts or resumes a managed move on a host drain's authority instead of
     * the owner's. Composition passes this only to the drain worker; it is not
     * a route, and an administrator's move of one account is `moveForAdmin`.
     * The account rule is checked before admission and again inside the
     * serialized operation. A new move is admitted only while its drain run
     * admits it under the move's id; a move that already exists is resumed or
     * replayed without asking. */
    async moveForDrain(input) {
      const { did, sourcePdsId, targetPdsId, transferId, drainId } =
        input ?? {};
      for (const value of [did, sourcePdsId, targetPdsId, transferId, drainId])
        if (typeof value !== "string" || !value)
          throw error(
            "InvalidRequest",
            "A drain move needs did, sourcePdsId, targetPdsId, transferId and drainId",
          );
      if (sourcePdsId === targetPdsId)
        throw error("InvalidPds", "Choose another configured PDS");
      // The run is the only authority for a new move, and only the drain
      // store can say whether it still admits this one.
      if (typeof authorizeDrainMove !== "function")
        throw error(
          "PdsDrainConflict",
          "A drain move is not admitted without its drain run",
          409,
        );
      if (typeof accounts.readCurrentDepartureHold !== "function")
        throw error(
          "PdsDrainConflict",
          "A drain move requires departure hold verification",
          409,
        );
      const request = { did, sourcePdsId, targetPdsId, transferId };
      const early = await planMove(request, drainRefusal);
      if (early.complete) return drainResult(early.complete);
      if (early.admit) {
        await assertMovableBlobs(early.admit, { isCounted: false });
        await assertMovableSpaces(early.admit, targetPdsId, {
          isCounted: false,
          audience: "operator",
        });
      }
      return drainResult(
        await performMove(request, drainRefusal, async () => {
          // The run must still admit this move.
          await authorizeDrainMove({ drainId, did, transferId });
          return { kind: "host-drain", drainId };
        }),
      );
    },
    /** Starts or resumes a managed move on an administrator's authority, and
     * answers once the move is complete. `transferId` is the caller's: a repeat
     * names the same move. The id of an owner's or a drain's move is refused:
     * their moves are not resumed here. `authorize` (optional) receives
     * `{ did, sourcePdsId, targetPdsId }` inside the admission transaction and
     * throws to refuse. The record of who asked is stored in that transaction.
     * `authority` is the actor, with the checks of a host-scoped one, who must
     * administer both hosts: of a new move inside its admission transaction,
     * and of a saved one before it is resumed or answered.
     * An admitted move that stops is finished by `reconcile`, or given up with
     * `cancelForAdmin` when it has not started. */
    async moveForAdmin({
      did,
      targetPdsId,
      transferId,
      authorize,
      ...authority
    }) {
      const { actor } = authority;
      for (const value of [did, targetPdsId, transferId])
        if (typeof value !== "string" || !value)
          throw error(
            "InvalidRequest",
            "A move needs did, targetPdsId and transferId",
          );
      const authorizeFor = (hostIds) =>
        authorizeMove(authority, "admin-move", did, hostIds);
      const request = {
        did,
        targetPdsId,
        transferId,
        authorizedBy: "admin",
        authorizeFor,
      };
      const refusal = {
        account: (row) =>
          row.pdsId === targetPdsId && row.status === "active"
            ? error("InvalidPds", "The account is already on this PDS")
            : error(
                "AccountUnavailable",
                "Only an active account without a takedown or a departure hold can be moved",
                409,
              ),
        spent: () =>
          error(
            "PdsLifecycleIneligible",
            "The destination refused this move, and nothing was moved. The move has ended: start another one, with a new transfer id.",
            409,
          ),
      };
      const early = await planMove(request, refusal);
      if (early.complete) return moveView(early.complete);
      if (early.admit) {
        await assertEligibleTarget(targetPdsId);
        await assertMovableIdentity(did);
        await assertMovableBlobs(early.admit, { isCounted: true });
        await assertMovableSpaces(early.admit, targetPdsId);
      }
      try {
        return moveView(
          await performMove(request, refusal, async ({ pdsId }) => {
            await authorizeFor([pdsId, targetPdsId]);
            await authorize?.({ did, sourcePdsId: pdsId, targetPdsId });
            await db.set(
              "security:events",
              randomUUID(),
              adminAuditEvent("admin-move", did, actor, {
                transferId,
                sourceHostId: pdsId,
                targetHostId: targetPdsId,
              }),
            );
            return {
              kind: "admin",
              actorDid: actor.did,
              actorRole: actor.role,
            };
          }),
        );
      } catch (error_) {
        const saved = await db.get("migration:history", transferId);
        if (
          saved?.did !== did ||
          saved.targetPdsId !== targetPdsId ||
          saved.authorization?.kind !== "admin"
        )
          throw error_;
        await authorizeFor(hostsOf(saved));
        if (saved.phase === "complete") return moveView(saved);
        if (saved.phase === "refused")
          throw saved.placementRefused === true ? refusal.spent() : error_;
        throw await stoppedMove(did, error_);
      }
    },
    /** The account's current or latest move, whoever authorized it, or null.
     * For administrators. */
    async moveStatus(did) {
      const operation = await read(did);
      return operation ? moveView(operation) : null;
    },
    /** Gives up a move that an administrator started, on the terms of
     * `abandonUnstarted`. Answers "abandoned", also for a move given up
     * before, or "kept". `authority` is as for `moveForAdmin`. */
    async cancelForAdmin({ did, transferId, ...authority }) {
      const saved = await db.get("migration:history", transferId);
      const authorize = () =>
        authorizeMove(
          authority,
          "admin-move-cancelled",
          did,
          saved?.did === did ? hostsOf(saved) : [],
        );
      await authorize();
      if (saved?.did !== did || saved.authorization?.kind !== "admin")
        throw error(
          "OperationConflict",
          "The transfer id names no move of this account that an administrator started",
          409,
        );
      const outcome = await this.abandonUnstarted(transferId, {
        authorize,
        record: () =>
          db.set(
            "security:events",
            randomUUID(),
            adminAuditEvent("admin-move-cancelled", did, authority.actor, {
              transferId,
            }),
          ),
      });
      if (outcome === "abandoned") return outcome;
      const kept = await db.get("migration:history", transferId);
      return kept.abandoned === true ? "abandoned" : "kept";
    },
    async transferStatus(transferId) {
      const operation = await db.get("migration:history", transferId);
      if (!operation) return null;
      const { id, did, phase, sourcePdsId, targetPdsId, lastError, updatedAt } =
        operation;
      return {
        id,
        did,
        phase,
        sourcePdsId,
        targetPdsId,
        lastError,
        updatedAt,
        abandoned: operation.abandoned === true,
      };
    },
    /** Gives up the managed move that `transferId` names when it has not
     * started: nothing was reserved, signed or written on any PDS or on the
     * directory, and the account is on its source host with the status it
     * had at admission. In one transaction the destination reservation and
     * the DID's transfer claim are released, the journal ends `refused` with
     * `abandoned`, and the move's authority operation completes. That
     * operation is taken as `reconcile` takes it, so an abandon never runs
     * beside a resume. Nothing is sent to a PDS or the directory. Answers
     * "abandoned", or "kept" when the move cannot be given up: then nothing
     * has changed. Both options run in the transaction that gives the move up:
     * `authorize` first, which throws to refuse, and `record` last. */
    async abandonUnstarted(transferId, { authorize, record } = {}) {
      const saved = await db.get("migration:history", transferId);
      const { did, authorityOperationId, targetPdsId } = saved ?? {};
      if (typeof authorityOperationId !== "string") return "kept";
      try {
        const abandoned = await ownership.resumePending(
          did,
          authorityOperationId,
          { kind: "managed-migration", request: { targetPdsId } },
          () =>
            db.transact(async () => {
              await authorize?.();
              const reservation = await placement.read(ownership.currentClaim);
              const move = await db.get("migration:history", transferId);
              const current = await read(did);
              const account = await accounts.get(did);
              if (
                !move ||
                !(await isUnstarted(
                  move,
                  current,
                  account,
                  authorityOperationId,
                ))
              )
                return false;
              // The placement judges the reservation and every attempt
              // recorded for the operation. It refuses, and changes nothing,
              // when any of them may have left an obligation on a PDS.
              await placement.releaseUnstarted(
                ownership.currentClaim,
                reservation.id,
              );
              await journal(move, { phase: "refused", abandoned: true });
              if (!(await transfers.release(transferOwner(move))))
                throw error(
                  "OperationConflict",
                  "Migration claim changed",
                  409,
                );
              await ownership.checkpoint("migration-abandoned", null, false);
              await record?.();
              return true;
            }),
        );
        return abandoned ? "abandoned" : "kept";
      } catch (error_) {
        if (notAbandoned(error_)) return "kept";
        throw error_;
      }
    },
    async status(principal, { did = principal?.did } = {}) {
      await requireOwner(principal, did);
      const operation = await read(did);
      if (!operation) return null;
      const { id, phase, sourcePdsId, targetPdsId, lastError, updatedAt } =
        operation;
      return { id, did, phase, sourcePdsId, targetPdsId, lastError, updatedAt };
    },
    async reconcile() {
      const results = [];
      for (const { value } of await db.list("migration:operations")) {
        if (value.phase === "refused") continue;
        const intent = {
          kind: "managed-migration",
          request: { targetPdsId: value.targetPdsId },
        };
        const operationId = value.authorityOperationId;
        if (typeof operationId !== "string") continue;
        try {
          const acquire =
            value.phase === "complete"
              ? ownership.resumeAcknowledged
              : ownership.resumePending;
          results.push(
            await acquire(
              value.did,
              operationId,
              { ...intent, completeOnReturn: true },
              async () => {
                const current = await read(value.did);
                if (
                  current?.authorityOperationId !== operationId ||
                  current.targetPdsId !== value.targetPdsId
                )
                  throw Object.assign(
                    new Error("The nominated migration is no longer pending"),
                    { code: "OperationNoLongerPending" },
                  );
                return resume(current);
              },
            ),
          );
        } catch (error_) {
          if (error_.code === "OperationNoLongerPending") continue;
          results.push({
            did: value.did,
            status: "pending",
            error: error_.error ?? error_.name,
          });
        }
      }
      return results;
    },
  };
}

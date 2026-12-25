import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { hasDpopError } from "./helpers/outgoing-moover.mjs";
import { forkOrigin } from "./outgoing-moover-gate.mjs";
import { forkSurface, spacesModes } from "./outgoing-moover-fork-surface.mjs";

// The A0' traffic recorder, core. It classifies every request the preflight
// browser page issues exactly once, from the fork surface and the runtime
// origins, and captures on arrival every fact a leg needs. It judges nothing:
// the legs (and the per-load Spaces admission) read the plain records it
// returns. A request outside the surface is recorded under a failing kind,
// never admitted here.
//
// The browser keeps a response body only while the document that received it
// is alive, and Playwright asks the browser for the body only when it is
// read. Every body is therefore read inside `captureArrival`, started
// synchronously from the response handler, and never again. Only enumerated
// facts are kept; no body or URL query is retained, and the only header text
// in a record is the WWW-Authenticate challenge of a rejection. The recorder
// also holds the tokens sent to the managed PDS, for comparison only; no
// record or snapshot carries them.
//
// `runtime` names the sandbox origins and the fixture:
//   issuer   Entryway's origin
//   managed  the fixture's managed PDS origin, taken from its DID document
//            (managedSourceForDid), never a constant
//   target   the move target (stock pds3) origin
//   plc      the sandbox PLC directory origin
//   did      the fixture DID
//   handle   the fixture handle
// The fork origin is the gate's `forkOrigin`.

export const requestKinds = Object.freeze([
  // Third-party and non-sandbox origins. Tolerated only when exactly listed
  // and only while response-less; the legs judge that.
  "foreign-tolerated",
  "foreign-unlisted",
  // The sandbox PLC directory.
  "plc-document-read",
  "plc-other",
  // The Space requests of surface.spaces, by origin role, method and path.
  // Query, body, credentials, count and order are judged by the admission
  // legs from the facts below.
  "space-managed-post",
  "space-managed-read",
  "space-managed-list",
  "space-target-post",
  "space-managed-export-meta",
  "space-target-import-meta",
  "space-managed-get-repo",
  "space-target-import-repo",
  "space-managed-list-blobs",
  "space-managed-get-blob",
  // Other XRPC.
  "xrpc-read",
  "xrpc-unlisted",
  "move-write-candidate",
  // Non-XRPC writes.
  "issuer-write",
  "write-unexpected",
  // Non-XRPC reads on sandbox origins.
  "metadata-read",
  "read",
]);

const readMethods = ["GET", "HEAD", "OPTIONS"];
const rejectionStatuses = [400, 401, 403];
const xrpcPrefix = "/xrpc/";
const resolveHandlePath = `${xrpcPrefix}com.atproto.identity.resolveHandle`;

const { managedPost, managedRead } = forkSurface.spaces.perLoadWithSession;
const { targetPost } = forkSurface.spaces.perLoadPerDestinationUrl;
const { managedList, targetPost: transferTargetPost } =
  forkSurface.spaces.perTransfer;
const { withSpacesTransfer } = forkSurface.spaces;
const withSpacesRules = [
  ["space-managed-export-meta", withSpacesTransfer.managedExportMeta],
  ["space-target-import-meta", withSpacesTransfer.targetImportMeta],
  ["space-managed-get-repo", withSpacesTransfer.managedGetRepo],
  ["space-target-import-repo", withSpacesTransfer.targetImportRepo],
  ["space-managed-list-blobs", withSpacesTransfer.managedListBlobs],
  ["space-managed-get-blob", withSpacesTransfer.managedGetBlob],
];
const spacesScope = forkSurface.spaces.grantedScope.value;

function originRoles(runtime) {
  const roles = new Map([
    [forkOrigin, "fork"],
    [runtime.issuer, "issuer"],
    [runtime.managed, "managed"],
    [runtime.target, "target"],
    [runtime.plc, "plc"],
  ]);
  // Two roles on one origin would make every role-based rule ambiguous.
  assert.equal(roles.size, 5, "the runtime origins are five distinct origins");
  return roles;
}

function assertRuntime(runtime) {
  assert.match(runtime.did, /^did:plc:[a-z2-7]{24}$/);
  for (const role of ["issuer", "managed", "target", "plc"])
    assert.equal(
      new URL(runtime[role]).origin,
      runtime[role],
      `runtime.${role} is a bare origin`,
    );
}

function toleratedForeign({ method, origin, pathname }) {
  const listed = forkSurface.toleratedForeign.some(
    (entry) =>
      entry.method === method &&
      entry.origin === origin &&
      entry.pathname === pathname,
  );
  const { directory } = forkSurface;
  const directoryRead =
    origin === directory.origin &&
    method === directory.method &&
    pathname.startsWith(xrpcPrefix) &&
    directory.methods.includes(pathname.slice(xrpcPrefix.length));
  return listed || directoryRead;
}

const sameShape = (entry, role, method, pathname) =>
  entry.origin === role &&
  entry.method === method &&
  entry.pathname === pathname;

function classifyTargetOrTransferSpace(role, method, pathname, searchParams) {
  if (sameShape(targetPost, role, method, pathname))
    return { role, kind: "space-target-post" };
  for (const [kind, rule] of withSpacesRules) {
    if (
      sameShape(rule, role, method, pathname) &&
      (method !== "GET" || searchParams.has("space"))
    )
      return { role, kind };
  }
  return null;
}

// Pure classification of one request. Returns `{ role, kind }` where `role` is
// an origin role or "foreign". `url` is the absolute request URL.
export function classifyRequest({ method, url }, runtime) {
  const { origin, pathname, search, searchParams } = new URL(url);
  const role = originRoles(runtime).get(origin);
  if (role === undefined)
    return {
      role: "foreign",
      kind: toleratedForeign({ method, origin, pathname })
        ? "foreign-tolerated"
        : "foreign-unlisted",
    };
  if (role === "plc") {
    const documentRead =
      method === forkSurface.plcDocumentPath.method &&
      pathname === forkSurface.plcDocumentPath.pathOf(runtime.did);
    return { role, kind: documentRead ? "plc-document-read" : "plc-other" };
  }
  if (sameShape(managedPost, role, method, pathname))
    return { role, kind: "space-managed-post" };
  if (sameShape(managedRead, role, method, pathname))
    return {
      role,
      kind:
        search === `?${managedList.query}`
          ? "space-managed-list"
          : "space-managed-read",
    };
  const space = classifyTargetOrTransferSpace(
    role,
    method,
    pathname,
    searchParams,
  );
  if (space) return space;
  if (!readMethods.includes(method)) {
    if (pathname.startsWith(xrpcPrefix))
      return { role, kind: "move-write-candidate" };
    const issuerWrite =
      role === "issuer" &&
      forkSurface.issuerWrites.some(
        (entry) => entry.method === method && entry.pathname === pathname,
      );
    return { role, kind: issuerWrite ? "issuer-write" : "write-unexpected" };
  }
  if (pathname.startsWith(xrpcPrefix)) {
    const listed = forkSurface.readableXrpc[role]?.some(
      (entry) => entry.method === pathname.slice(xrpcPrefix.length),
    );
    return { role, kind: listed ? "xrpc-read" : "xrpc-unlisted" };
  }
  const metadata = forkSurface.metadataReads.some((entry) =>
    sameShape(entry, role, method, pathname),
  );
  return { role, kind: metadata ? "metadata-read" : "read" };
}

// Starts a read now and never rejects. A read that fails, or cannot even
// start, is `{ ok: false }`, which is not the same as an absent header
// (`{ ok: true, value: null }`).
function begin(start) {
  const failed = { ok: false, value: null };
  try {
    return Promise.resolve(start()).then(
      (value) => ({ ok: true, value: value ?? null }),
      () => failed,
    );
  } catch {
    return Promise.resolve(failed);
  }
}

const present = (read) => (read.ok ? Boolean(read.value) : null);
const tokenDigest = (token) =>
  token ? createHash("sha256").update(token).digest("hex") : "";
const credentials = (read) => {
  const match = /^\s*(\S+)\s+(\S+)/.exec(read.value ?? "");
  return {
    scheme: match ? match[1].toLowerCase() : "",
    tokenHash: match ? tokenDigest(match[2]) : "",
  };
};

function parsed(read) {
  if (!read.ok || typeof read.value !== "string") return null;
  try {
    return JSON.parse(read.value);
  } catch {
    // A readable body that is not JSON names nothing.
    return null;
  }
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function rejectionFacts(status, read, body) {
  return {
    status,
    nonce: Boolean(read.nonce.value),
    wwwAuthenticate: read.challenge.value ?? null,
    error: typeof body?.error === "string" ? body.error : undefined,
    bodyRead: read.body.ok && typeof read.body.value === "string",
  };
}

function tokenGrantFacts(body, did) {
  const tokenSub = typeof body?.sub === "string" ? body.sub : null;
  const spacesGranted =
    typeof body?.scope === "string" &&
    body.scope.split(" ").includes(spacesScope);
  const accessToken =
    typeof body?.access_token === "string" ? body.access_token : "";
  const issuedSourceHash = tokenDigest(accessToken);
  const issuedApprovedSourceHash =
    issuedSourceHash && tokenSub === did && spacesGranted
      ? issuedSourceHash
      : "";
  return {
    tokenSub,
    spacesGranted,
    issuedSourceHash,
    issuedApprovedSourceHash,
  };
}

function sessionFacts(body) {
  return typeof body?.did === "string" && typeof body?.handle === "string"
    ? { did: body.did, handle: body.handle }
    : null;
}

function classifyArrivalPayload(
  { status, rejected, tokenGrant, sessionRead, spacesListed, targetAccount },
  read,
  did,
) {
  const body = parsed(read.body ?? { ok: false });
  const facts = {
    status,
    proof: present(read.proof),
    authorization: present(read.authorization),
  };
  if (rejected) facts.rejection = rejectionFacts(status, read, body);
  let issuedSourceHash = "";
  let issuedApprovedSourceHash = "";
  if (tokenGrant) {
    const grant = tokenGrantFacts(body, did);
    facts.tokenSub = grant.tokenSub;
    facts.spacesGranted = grant.spacesGranted;
    issuedSourceHash = grant.issuedSourceHash;
    issuedApprovedSourceHash = grant.issuedApprovedSourceHash;
  }
  if (sessionRead) facts.session = sessionFacts(body);
  if (spacesListed) {
    const spacesCount = Array.isArray(body?.spaces) ? body.spaces.length : null;
    facts.noSpaces = spacesCount === 0;
    facts.spacesCount = spacesCount;
  }
  const issuedDestinationHash =
    targetAccount && typeof body?.accessJwt === "string"
      ? tokenDigest(body.accessJwt)
      : "";
  const { scheme, tokenHash } = credentials(read.authorization);
  return {
    facts,
    meta: {
      scheme,
      tokenHash,
      issuedSourceHash,
      issuedApprovedSourceHash,
      issuedDestinationHash,
    },
  };
}

const targetAccountPaths = new Set([
  `${xrpcPrefix}com.atproto.server.createAccount`,
  `${xrpcPrefix}com.atproto.server.createSession`,
]);

// BEGIN arrival: the only place a response body or a header is read.
// Started synchronously from the response handler, before any navigation can
// unload the document that received the response. Resolves to the facts of
// the response and private credential digests (never exposed in snapshots) and
// never rejects; a read that does not finish within the budget leaves its
// facts unread, which fails the leg that needs them.
function captureArrival(response, record, budgetMs, did) {
  const request = response.request();
  const status = response.status();
  const rejected = rejectionStatuses.includes(status);
  const tokenGrant =
    record.kind === "issuer-write" &&
    record.pathname === "/oauth/token" &&
    status === 200;
  const sessionRead =
    record.kind === "xrpc-read" &&
    record.method === "GET" &&
    record.role === "managed" &&
    record.pathname === `${xrpcPrefix}com.atproto.server.getSession` &&
    status === 200;
  const spacesListed =
    (record.kind === "space-managed-read" ||
      record.kind === "space-managed-list") &&
    status === 200;
  const targetAccount =
    record.role === "target" &&
    record.method === "POST" &&
    targetAccountPaths.has(record.pathname) &&
    status === 200;
  const destinationProbe = record.kind === "space-target-post";
  const reads = {
    proof: begin(() => request.headerValue("dpop")),
    authorization: begin(() => request.headerValue("authorization")),
    nonce: rejected ? begin(() => response.headerValue("dpop-nonce")) : null,
    challenge: rejected
      ? begin(() => response.headerValue("www-authenticate"))
      : null,
    body:
      rejected || tokenGrant || sessionRead || spacesListed || targetAccount
        ? begin(() => response.text())
        : null,
  };
  const unread = {
    facts: {
      status,
      proof: null,
      authorization: null,
      ...(rejected && {
        rejection: {
          status,
          nonce: false,
          wwwAuthenticate: null,
          error: undefined,
          bodyRead: false,
        },
      }),
      ...(tokenGrant && { tokenSub: null, spacesGranted: false }),
      ...(sessionRead && { session: null }),
      ...(spacesListed && { noSpaces: false, spacesCount: null }),
      ...(destinationProbe && { destinationSession: false }),
    },
    meta: null,
  };
  const names = Object.keys(reads);
  const classified = Promise.all(names.map((name) => reads[name])).then(
    (values) =>
      classifyArrivalPayload(
        {
          status,
          rejected,
          tokenGrant,
          sessionRead,
          spacesListed,
          targetAccount,
        },
        Object.fromEntries(names.map((name, index) => [name, values[index]])),
        did,
      ),
  );
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve(unread), budgetMs);
  });
  return Promise.race([classified, budget]).finally(() => clearTimeout(timer));
}
// END arrival

// A recorder fed by `onRequest` and `onResponse`. `snapshot()` waits for every
// arrival capture and returns plain, frozen data in issue order:
//   seq            order of the request event among all events
//   answeredSeq    order of the response event, or null when response-less
//   method, origin, pathname
//   role, kind     from classifyRequest
//   navigation     a main-frame navigation request (a document load)
//   grantType      the token request's grant_type (issuer token endpoint)
//   bodyMatches    Space posts: the body equals the surface body exactly
//   queryMatches   Space read: the whole query equals the surface query
//   handleMatches  GET of resolveHandle: its handle parameter equals
//                  runtime.handle
//   facts          null when response-less, otherwise captureArrival's facts
export function createTrafficRecorder(
  runtime,
  { rejectionReadBudgetMs = 10_000 } = {},
) {
  assertRuntime(runtime);
  originRoles(runtime);
  const records = [];
  const byRequest = new Map();
  const arrivals = [];
  const destinationMarks = [];
  const captureMeta = new Map();
  let seq = 0;

  const onRequest = (request) => {
    const { protocol, origin, pathname, search } = new URL(request.url());
    if (protocol === "data:" || protocol === "blob:") return;
    const method = request.method();
    const { role, kind } = classifyRequest(
      { method, url: request.url() },
      runtime,
    );
    const record = {
      seq: seq++,
      answeredSeq: null,
      method,
      origin,
      pathname,
      role,
      kind,
      navigation:
        request.isNavigationRequest() && request.frame().parentFrame() === null,
      facts: null,
    };
    if (kind === "issuer-write" && pathname === "/oauth/token")
      record.grantType =
        new URLSearchParams(request.postData() ?? "").get("grant_type") ?? null;
    // Read at request time, like every other fact kept.
    if (kind === "space-managed-post" || kind === "space-target-post")
      record.bodyMatches =
        request.postData() ===
        (kind === "space-managed-post" ? managedPost.body : targetPost.body);
    // One boolean, read at request time: whether the resolver was asked for
    // the fixture handle. The query itself is not kept.
    if (method === "GET" && pathname === resolveHandlePath)
      record.handleMatches =
        new URL(request.url()).searchParams.get("handle") === runtime.handle;
    if (kind === "space-managed-read")
      record.queryMatches = search === `?${managedRead.query}`;
    records.push(record);
    byRequest.set(request, record);
  };

  const onResponse = (response) => {
    const { protocol } = new URL(response.url());
    if (protocol === "data:" || protocol === "blob:") return;
    const record = byRequest.get(response.request());
    if (!record) return;
    record.answeredSeq = seq++;
    // A foreign answer is a fact on its own: the status is all it keeps.
    if (record.role === "foreign") {
      record.facts = { status: response.status() };
      return;
    }
    arrivals.push(
      captureArrival(response, record, rejectionReadBudgetMs, runtime.did).then(
        ({ facts, meta }) => {
          record.facts = facts;
          if (meta) captureMeta.set(record, meta);
        },
      ),
    );
  };

  return {
    onRequest,
    onResponse,
    // The driver calls this when the wizard holds a destination URL. The mark
    // takes its place in the same event order as the requests; the Space
    // admission accepts the destination probe only after a mark of its load.
    markDestinationChosen() {
      destinationMarks.push(seq++);
    },
    destinationMarks() {
      return Object.freeze([...destinationMarks]);
    },
    // A position in the same event order, for a leg that must judge only the
    // requests issued after it (an integer; nothing else is kept).
    position() {
      return seq++;
    },
    async snapshot() {
      // A capture may start while an earlier one is awaited: wait until no
      // capture is pending, not for the arrivals known at the first read.
      let awaited = 0;
      while (awaited < arrivals.length) {
        const upTo = arrivals.length;
        await Promise.all(arrivals.slice(awaited, upTo));
        awaited = upTo;
      }
      // Correlate token digests only after every arrival has finished so
      // response timing can never hide a forwarded source token or accept a
      // wrong session token.
      const sourceTokens = new Set();
      const approvedSourceTokens = new Set();
      const destinationTokens = new Set();
      for (const record of records) {
        const meta = captureMeta.get(record);
        if (!meta) continue;
        if (record.role === "managed" && meta.tokenHash)
          sourceTokens.add(meta.tokenHash);
        if (meta.issuedSourceHash) sourceTokens.add(meta.issuedSourceHash);
        if (meta.issuedApprovedSourceHash)
          approvedSourceTokens.add(meta.issuedApprovedSourceHash);
        if (meta.issuedDestinationHash)
          destinationTokens.add(meta.issuedDestinationHash);
      }
      return Object.freeze(
        records.map((record) => {
          const facts = structuredClone(record.facts);
          const meta = captureMeta.get(record);
          if (facts && sourceSessionSpaceKinds.has(record.kind)) {
            facts.sourceSession =
              meta !== undefined &&
              facts.proof === true &&
              meta.scheme === "dpop" &&
              meta.tokenHash !== "" &&
              (approvedSourceTokens.size === 0 ||
                approvedSourceTokens.has(meta.tokenHash));
          }
          if (facts && destinationSessionSpaceKinds.has(record.kind)) {
            facts.destinationSession =
              meta !== undefined &&
              meta.scheme === "bearer" &&
              meta.tokenHash !== "" &&
              !sourceTokens.has(meta.tokenHash) &&
              (destinationTokens.size === 0 ||
                destinationTokens.has(meta.tokenHash));
          }
          return deepFreeze({ ...record, facts });
        }),
      );
    },
  };
}

// Records every request of `page` from now on: the recorder's handlers wired
// to the page's request and response events.
export function recordTraffic(page, runtime, options) {
  const recorder = createTrafficRecorder(runtime, options);
  page.on("request", recorder.onRequest);
  page.on("response", recorder.onResponse);
  return recorder;
}

// Per-load Spaces admission (surface.spaces, plan 012 §2 and U-1). A load is
// a main-frame navigation to the fork origin; the requests that follow it,
// up to the next such navigation, belong to it. Pure: it reads the records of
// `snapshot()` and the marks of `destinationMarks()` and judges nothing else.
// Returns `{ ok: true, counts }` or `{ ok: false, rule, seq }` for the first
// request that breaks a rule, `rule` being a name of `spacesAdmissionRules`.
export const spacesAdmissionRules = Object.freeze([
  "space-before-first-load",
  "space-other-origin",
  "space-other-method",
  "space-without-session",
  "space-managed-post-body",
  "space-managed-post-answer",
  "space-managed-post-repeated",
  "space-managed-read-query",
  "space-managed-read-before-post",
  "space-managed-read-credentials",
  "space-managed-read-answer",
  "space-managed-read-repeated",
  "space-managed-list-outside-transfer",
  "space-managed-list-credentials",
  "space-managed-list-answer",
  "space-managed-list-repeated",
  "space-target-post-body",
  "space-target-post-credentials",
  "space-target-post-before-destination",
  "space-target-post-answer",
  "space-target-post-repeated",
  "space-transfer-outside-window",
  "space-transfer-credentials",
  "space-transfer-answer",
  "space-transfer-order",
]);

const spaceMethodPath = /^\/xrpc\/(?:[^/]*\.)?(?:space|memberspace)\./;
export const spaceKinds = Object.freeze([
  "space-managed-post",
  "space-managed-read",
  "space-managed-list",
  "space-target-post",
]);
export const withSpacesTransferKinds = Object.freeze(
  withSpacesRules.map(([kind]) => kind),
);
const managedSpaceTransferKinds = new Set([
  "space-managed-export-meta",
  "space-managed-get-repo",
  "space-managed-list-blobs",
  "space-managed-get-blob",
]);
const sourceSessionSpaceKinds = new Set([
  "space-managed-read",
  "space-managed-list",
  ...managedSpaceTransferKinds,
]);
const destinationSessionSpaceKinds = new Set([
  "space-target-post",
  "space-target-import-meta",
  "space-target-import-repo",
]);
const { mayBePrecededBy } = managedRead;

// The fork's OAuth client discards the body of a challenge before it retries,
// so the browser may have no body left to read. The WWW-Authenticate header is
// what the client itself acts on, and it names the challenge on its own.
export const isHeaderNonceChallenge = ({ facts }) =>
  facts?.status === mayBePrecededBy.status &&
  hasDpopError(facts.rejection?.wwwAuthenticate, mayBePrecededBy.error);
export const isNonceChallenge = (entry) =>
  entry.facts?.rejection?.nonce === true &&
  (isHeaderNonceChallenge(entry) ||
    (entry.facts?.status === mayBePrecededBy.status &&
      entry.facts.rejection?.error === mayBePrecededBy.error));

// Folds each nonce challenge into the retry it belongs to: a read sent after
// the challenge was answered. Returns the logical reads, or the first request
// that is a lone challenge or was not answered with an empty list.
function listMatchesMode(facts, spacesMode) {
  if (spacesMode === "with-spaces")
    return Number.isInteger(facts.spacesCount) && facts.spacesCount > 0;
  return facts.noSpaces === true;
}

function logicalReads(reads, status, spacesMode = "no-spaces") {
  const logical = [];
  for (let at = 0; at < reads.length; at += 1) {
    const read = reads[at];
    let final = read;
    if (isNonceChallenge(read)) {
      final = reads[at + 1];
      if (
        final === undefined ||
        read.answeredSeq === null ||
        final.seq < read.answeredSeq
      )
        return { logical, offender: read };
      at += 1;
    }
    if (
      final.facts?.status !== status ||
      !listMatchesMode(final.facts, spacesMode)
    )
      return { logical, offender: final };
    logical.push(final);
  }
  return { logical, offender: null };
}

// The managed PDS answers these reads, so each must prove who is asking with a
// DPoP-bound source session (matching the approved grant when observed).
const sourceSession = ({ facts }) =>
  facts === null || facts.sourceSession === true;

// Evaluates D-CR-2 target-probe count limits for one load, updating the
// cross-load transfer-probe counter. Returns the first offending target entry
// when a limit is exceeded, or null when the load conforms.
function checkLoadTargetCounts(
  targets,
  {
    transferStartSeq,
    transferEndSeq,
    transferTargetPosts,
    maxInTransfer = transferTargetPost.maxPerTransfer,
  },
) {
  if (transferStartSeq !== null) {
    const preTransfer = targets.filter(
      (target) => target.seq < transferStartSeq,
    );
    const inTransfer = targets.filter(
      (target) =>
        target.seq >= transferStartSeq &&
        (transferEndSeq === null || target.seq < transferEndSeq),
    );
    const postTransfer =
      transferEndSeq === null
        ? []
        : targets.filter((target) => target.seq >= transferEndSeq);
    if (preTransfer.length > targetPost.maxPerDestinationUrl)
      return {
        offender: preTransfer[targetPost.maxPerDestinationUrl],
        transferTargetPosts,
      };
    if (transferTargetPosts + inTransfer.length > maxInTransfer)
      return {
        offender: inTransfer[Math.max(0, maxInTransfer - transferTargetPosts)],
        transferTargetPosts,
      };
    if (postTransfer.length > 0)
      return {
        offender: postTransfer[0],
        transferTargetPosts,
      };
    return {
      offender: null,
      transferTargetPosts: transferTargetPosts + inTransfer.length,
    };
  }
  if (targets.length > targetPost.maxPerDestinationUrl)
    return {
      offender: targets[targetPost.maxPerDestinationUrl],
      transferTargetPosts,
    };
  return { offender: null, transferTargetPosts };
}

const transferOrderDeps = {
  "space-managed-export-meta": {
    prereq: null,
    forbids: "space-target-import-repo",
  },
  "space-target-import-meta": {
    prereq: "space-managed-export-meta",
    forbids: "space-target-import-repo",
  },
  "space-managed-get-repo": { prereq: null, forbids: null },
  "space-target-import-repo": {
    prereq: "space-managed-get-repo",
    afterIfPresent: "space-target-import-meta",
  },
  "space-managed-list-blobs": {
    prereq: "space-target-import-repo",
    forbids: null,
  },
  "space-managed-get-blob": {
    prereq: "space-managed-list-blobs",
    forbids: null,
  },
};

function checkTransferOrder(final, firstAnswered, lastAnswered) {
  const dep = transferOrderDeps[final.kind];
  if (dep.forbids && firstAnswered.has(dep.forbids)) return false;
  if (
    dep.prereq &&
    (!firstAnswered.has(dep.prereq) ||
      final.seq < firstAnswered.get(dep.prereq))
  )
    return false;
  if (
    dep.afterIfPresent &&
    lastAnswered.has(dep.afterIfPresent) &&
    final.seq < lastAnswered.get(dep.afterIfPresent)
  )
    return false;
  if (!firstAnswered.has(final.kind))
    firstAnswered.set(final.kind, final.answeredSeq);
  lastAnswered.set(final.kind, final.answeredSeq);
  return true;
}

const hasTransferCredentials = (entry, isManaged) =>
  isManaged
    ? entry.facts?.sourceSession === true
    : entry.facts?.proof === false && entry.facts?.destinationSession === true;

function resolveTransferFinal(entries, index, isManaged) {
  const entry = entries[index];
  if (!isManaged || !isNonceChallenge(entry))
    return { final: entry, nextIndex: index };
  const retry = entries[index + 1];
  if (
    retry?.kind !== entry.kind ||
    entry.answeredSeq === null ||
    retry.seq < entry.answeredSeq
  )
    return { final: null, nextIndex: index };
  return { final: retry, nextIndex: index + 1 };
}

function evaluateWithSpacesTransfer(entries, { inTransfer, fail }) {
  const firstAnswered = new Map();
  const lastAnswered = new Map();
  let count = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!inTransfer(entry)) return fail("space-transfer-outside-window", entry);
    const isManaged = managedSpaceTransferKinds.has(entry.kind);
    if (!hasTransferCredentials(entry, isManaged))
      return fail("space-transfer-credentials", entry);
    const { final, nextIndex } = resolveTransferFinal(entries, i, isManaged);
    i = nextIndex;
    if (final === null || final.facts?.status !== 200)
      return fail("space-transfer-answer", final ?? entry);
    if (final !== entry && !hasTransferCredentials(final, isManaged))
      return fail("space-transfer-credentials", final);
    if (!checkTransferOrder(final, firstAnswered, lastAnswered))
      return fail("space-transfer-order", final);
    count += 1;
  }
  return { ok: true, count };
}

const admittedSpaceKinds = (mode) =>
  mode === "with-spaces"
    ? [...spaceKinds, ...withSpacesTransferKinds]
    : spaceKinds;

const targetCredentialsAllowed = (target, inTx, mode) =>
  !inTx
    ? target.facts.authorization === false
    : target.facts.destinationSession ||
      (mode === "with-spaces" && target.facts.authorization === false);

function checkLoadTargetCountsWithMode(targets, opts) {
  const { spacesMode, inTransfer, transferTargetPosts } = opts;
  const maxInTransfer =
    transferTargetPost.maxPerTransfer +
    (spacesMode === "with-spaces"
      ? withSpacesTransfer.targetUnauthPost.maxPerTransfer
      : 0);
  const check = checkLoadTargetCounts(targets, { ...opts, maxInTransfer });
  if (check.offender !== null || spacesMode !== "with-spaces") return check;
  const inTx = targets.filter(inTransfer);
  const unauth = inTx.filter((t) => t.facts.authorization === false);
  const authed = inTx.filter((t) => t.facts.destinationSession);
  const offender =
    unauth[withSpacesTransfer.targetUnauthPost.maxPerTransfer] ??
    authed[transferTargetPost.maxPerTransfer] ??
    null;
  return offender ? { offender, transferTargetPosts } : check;
}

function finishSpacesAdmission(records, counts, opts) {
  if (opts.spacesMode === "with-spaces") {
    const entries = records.filter((e) =>
      withSpacesTransferKinds.includes(e.kind),
    );
    const res = evaluateWithSpacesTransfer(entries, opts);
    if (!res.ok) return res;
    counts.transferSpaceOps = res.count;
  }
  return { ok: true, counts: Object.freeze(counts) };
}

export function evaluateSpacesAdmission(
  records,
  destinationMarks = [],
  {
    transferStartSeq = null,
    transferEndSeq = null,
    spacesMode = "no-spaces",
  } = {},
) {
  assert.ok(spacesModes.includes(spacesMode), "unknown spaces mode");
  if (transferStartSeq !== null)
    assert.ok(
      Number.isInteger(transferStartSeq),
      "transferStartSeq must be an integer",
    );
  if (transferEndSeq !== null) {
    assert.ok(
      Number.isInteger(transferEndSeq),
      "transferEndSeq must be an integer",
    );
    assert.ok(
      transferStartSeq !== null && transferEndSeq >= transferStartSeq,
      "transferEndSeq requires transferStartSeq and must not precede it",
    );
  }
  const inTransfer = ({ seq }) =>
    transferStartSeq !== null &&
    seq >= transferStartSeq &&
    (transferEndSeq === null || seq < transferEndSeq);
  const forkLoad = (entry) => entry.navigation && entry.role === "fork";
  const counts = {
    loadsWithSession: 0,
    managedPosts: 0,
    managedReads: 0,
    targetPosts: 0,
  };
  const fail = (rule, entry) => ({ ok: false, rule, seq: entry.seq });

  const admittedKinds = admittedSpaceKinds(spacesMode);
  // Requests that are Space requests by method, whatever their origin.
  for (const entry of records) {
    if (!spaceMethodPath.test(entry.pathname)) continue;
    if (!admittedKinds.includes(entry.kind))
      return fail(
        entry.role === "managed" || entry.role === "target"
          ? "space-other-method"
          : "space-other-origin",
        entry,
      );
  }

  const firstLoad = records.find(forkLoad);
  const early = records.find(
    (entry) =>
      admittedKinds.includes(entry.kind) &&
      (firstLoad === undefined || entry.seq < firstLoad.seq),
  );
  if (early) return fail("space-before-first-load", early);

  const loads = [];
  for (const entry of records) {
    if (forkLoad(entry)) loads.push({ start: entry.seq, entries: [] });
    else loads.at(-1)?.entries.push(entry);
  }

  let transferTargetPosts = 0;
  let transferLists = 0;
  for (const [index, load] of loads.entries()) {
    const end = loads[index + 1]?.start ?? Infinity;
    const marks = destinationMarks.filter(
      (mark) => mark > load.start && mark < end,
    );
    const posts = load.entries.filter((e) => e.kind === "space-managed-post");
    const reads = load.entries.filter((e) => e.kind === "space-managed-read");
    const lists = load.entries.filter((e) => e.kind === "space-managed-list");
    const targets = load.entries.filter((e) => e.kind === "space-target-post");
    const hasSession = load.entries.some(
      (e) =>
        e.kind === "xrpc-read" &&
        e.method === "GET" &&
        e.role === "managed" &&
        e.pathname === "/xrpc/com.atproto.server.getSession" &&
        e.facts?.session,
    );
    if (hasSession) counts.loadsWithSession += 1;
    else {
      // Spaces requests belong to a load that holds a session.
      const stray = [...posts, ...reads, ...lists, ...targets].sort(
        (a, b) => a.seq - b.seq,
      )[0];
      if (stray !== undefined) return fail("space-without-session", stray);
    }

    for (const post of posts) {
      if (!post.bodyMatches) return fail("space-managed-post-body", post);
      if (post.facts?.status !== managedPost.answer.status)
        return fail("space-managed-post-answer", post);
    }
    if (posts.length > managedPost.maxPerLoad)
      return fail("space-managed-post-repeated", posts[managedPost.maxPerLoad]);
    counts.managedPosts += posts.length;

    for (const read of reads) {
      if (!read.queryMatches) return fail("space-managed-read-query", read);
      const answeredPost = posts[0];
      if (
        answeredPost === undefined ||
        answeredPost.answeredSeq === null ||
        read.seq < answeredPost.answeredSeq
      )
        return fail("space-managed-read-before-post", read);
      if (!sourceSession(read))
        return fail("space-managed-read-credentials", read);
    }
    const { logical, offender } = logicalReads(
      reads,
      managedRead.answer.status,
      spacesMode,
    );
    if (offender !== null) return fail("space-managed-read-answer", offender);
    if (logical.length > managedRead.maxLogicalReadsPerLoad)
      return fail(
        "space-managed-read-repeated",
        logical[managedRead.maxLogicalReadsPerLoad],
      );
    counts.managedReads += logical.length;

    const outside = lists.find((list) => !inTransfer(list));
    if (outside) return fail("space-managed-list-outside-transfer", outside);
    const unproven = lists.find((list) => !sourceSession(list));
    if (unproven) return fail("space-managed-list-credentials", unproven);
    const listed = logicalReads(lists, managedList.answer.status, spacesMode);
    if (listed.offender !== null)
      return fail("space-managed-list-answer", listed.offender);
    for (const list of listed.logical)
      if (++transferLists > managedList.maxPerTransfer)
        return fail("space-managed-list-repeated", list);

    for (const target of targets) {
      if (!target.bodyMatches) return fail("space-target-post-body", target);
      if (!marks.some((mark) => mark < target.seq))
        return fail("space-target-post-before-destination", target);
      // A response-less probe has no facts: it is not an admitted answer.
      if (target.facts === null)
        return fail("space-target-post-answer", target);
      // Inside transfer: destination-session (and at most one unauthenticated
      // pre-account probe in with-spaces mode). Outside: unauthenticated only.
      const allowed = targetCredentialsAllowed(
        target,
        inTransfer(target),
        spacesMode,
      );
      if (target.facts.proof !== false || !allowed)
        return fail("space-target-post-credentials", target);
      if (
        target.facts.status !== targetPost.answer.status ||
        target.facts.rejection?.error !== targetPost.answer.error
      )
        return fail("space-target-post-answer", target);
    }
    const targetCheck = checkLoadTargetCountsWithMode(targets, {
      transferStartSeq,
      transferEndSeq,
      transferTargetPosts,
      inTransfer,
      spacesMode,
    });
    if (targetCheck.offender !== null)
      return fail("space-target-post-repeated", targetCheck.offender);
    transferTargetPosts = targetCheck.transferTargetPosts;
    counts.targetPosts += targets.length;
  }
  return finishSpacesAdmission(records, counts, {
    inTransfer,
    fail,
    spacesMode,
  });
}

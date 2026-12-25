import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fakeExchanges } from "./outgoing-moover-fake-exchanges.mjs";
import { forkOrigin } from "./outgoing-moover-gate.mjs";
import {
  admitDepartureSpacesOperations,
  callbackLeg,
  codeExchangeLeg,
  controlAttemptLeg,
  controlDirectoryLeg,
  controlResolverLeg,
  headUnchangedLeg,
  parLeg,
  refreshLeg,
  resourceNonceLeg,
  sessionsLeg,
  spacesLeg,
  terminalOauthLeg,
  zeroMoveLeg,
} from "./outgoing-moover-legs.mjs";
import {
  createPreflightLedger,
  evaluatePreflightReceipts,
  isStepToken,
  parsePreflightReceiptLine,
  preflightCountNames,
  preflightPatterns,
} from "./outgoing-moover-preflight.mjs";
import {
  createTrafficRecorder,
  spacesAdmissionRules,
} from "./outgoing-moover-traffic.mjs";

// Every traffic case of the old preflight test file (97439db) is a row below,
// with the same step token and outcome, unless a row's `moved` says why not.
// The rows drive the real recorder with fake request and response objects (no
// browser, no fake page) and judge its snapshot with a leg.

const did = "did:plc:abcdefghijklmnopqrstuvwx";
const otherDid = "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz";
const runtime = {
  issuer: "https://entryway.atmosbox.internal",
  // Not the first destination: the managed origin comes from the DID
  // document, so no row may assume a fixed one.
  managed: "https://pds2.atmosbox.internal",
  target: "https://pds3.atmosbox.internal",
  plc: "https://plc.atmosbox.internal",
  did,
  handle: "fixture.pds2.atmosbox.internal",
};
const identity = { did, handle: runtime.handle };
const sessionUrl = `${runtime.managed}/xrpc/com.atproto.server.getSession`;
const documentUrl = `${runtime.plc}/${encodeURIComponent(did)}`;
const footerImageUrl = "https://storage.ko-fi.com/cdn/kofi1.png?v=6";
const footerSponsorUrl = "https://github.com/sponsors/fatfingers23/button";
const typeaheadUrl =
  "https://typeahead.waow.tech/xrpc/app.bsky.actor.searchActorsTypeahead?q=fixture.bsky.social&limit=5";

const proof = { dpop: "synthetic-proof" };
// The issuer's answer to a fresh context's first proof, in `exchange` terms.
const nonceChallenge = {
  status: 400,
  body: '{"error":"use_dpop_nonce","error_description":"nonce required"}',
  responseHeaders: { "dpop-nonce": "synthetic-nonce" },
};
const sessionChallenge = {
  status: 401,
  body: '{"error":"use_dpop_nonce","message":"nonce required"}',
  headers: {
    "dpop-nonce": "synthetic-nonce",
    "www-authenticate":
      'DPoP algs="ES256", error="use_dpop_nonce", error_description="nonce required"',
  },
};

// Plain request and answer helpers.
function exchange(
  ex,
  url,
  method,
  {
    requestBody = "",
    headers,
    responseHeaders,
    respond = true,
    ...answer
  } = {},
) {
  const request = ex.emitRequest(url, method, requestBody, headers);
  if (respond)
    ex.emitResponse(request, { ...answer, headers: responseHeaders });
  return request;
}
const get = (ex, url, answer) => exchange(ex, url, "GET", answer);
const post = (ex, url, answer) => exchange(ex, url, "POST", answer);
const issuerPost = (ex, path, answer) =>
  post(ex, `${runtime.issuer}${path}`, { headers: proof, ...answer });

function emitPar(
  ex,
  { status = 201, dpop = true, respond = true, challenge = false } = {},
) {
  return issuerPost(ex, "/oauth/par", {
    headers: dpop ? proof : {},
    respond,
    ...(challenge ? nonceChallenge : { status }),
  });
}

const fixtureToken = JSON.stringify({
  sub: did,
  token_type: "DPoP",
  scope: "atproto space:*?authority=*&action=read_self identity:*",
});
// What the managed PDS answers for an account without Spaces.
const noSpaces = '{"spaces":[]}';
function emitCodeExchange(
  ex,
  {
    status = 200,
    body = fixtureToken,
    dpop = true,
    respond = true,
    grant = "authorization_code",
  } = {},
) {
  return issuerPost(ex, "/oauth/token", {
    requestBody: `grant_type=${grant}&code=z`,
    headers: dpop ? proof : {},
    respond,
    status,
    body,
  });
}

function emitSession(
  ex,
  {
    status = 200,
    body = identity,
    dpop = true,
    respond = true,
    challenge = false,
    unreadable = false,
  } = {},
) {
  const request = ex.emitRequest(sessionUrl, "GET", "", dpop ? proof : {});
  if (respond)
    ex.emitResponse(request, {
      ...(challenge
        ? sessionChallenge
        : { status, body: JSON.stringify(body) }),
      unreadable,
    });
  return request;
}

// A main-frame navigation to the fork opens a document load.
function openLoad(ex, path, status = 200) {
  const request = ex.emitRequest(
    `${forkOrigin}${path}`,
    "GET",
    "",
    {},
    {
      navigation: true,
    },
  );
  ex.emitResponse(request, { status });
}

// The sign-in shape on managed 0.6.0: the fork page load issues its footer
// requests, which the sandbox never answers; the fork SDK reads the fixture's
// DID document twice; the issuer email form, PAR after one DPoP nonce
// challenge, code verification, consent, the callback document load, the code
// exchange, the session read after one nonce challenge, then the target's
// describeServer. The fork posts no form. `skip` removes exactly one leg.
function cleanRun(ex, { skip = [] } = {}) {
  const off = (name) => skip.includes(name);
  if (!off("footer")) {
    ex.emitRequest(footerImageUrl);
    ex.emitRequest(footerSponsorUrl);
  }
  if (!off("plc-document"))
    for (let read = 0; read < 2; read += 1) get(ex, documentUrl);
  issuerPost(ex, "/auth/email", { requestBody: "email=fixture@example.test" });
  if (!off("par")) {
    emitPar(ex, { challenge: true });
    emitPar(ex);
  }
  // signInRedirect leaves the fork document for the issuer.
  ex.navigate();
  issuerPost(ex, "/auth/verify", { requestBody: "otp=12345678" });
  issuerPost(ex, "/auth/consent");
  ex.navigate();
  if (!off("callback")) openLoad(ex, "/oauth/callback?code=z", 302);
  else openLoad(ex, "/moover");
  if (!off("token")) emitCodeExchange(ex);
  if (!off("session")) {
    emitSession(ex, { challenge: true });
    emitSession(ex);
  }
  get(ex, `${runtime.managed}/xrpc/com.atproto.server.describeServer`);
  get(ex, `${runtime.target}/xrpc/com.atproto.server.describeServer`);
}

const legsByName = {
  par: (records) => parLeg(records, runtime),
  callback: (records) => callbackLeg(records),
  code: (records) => codeExchangeLeg(records, runtime),
  oauth: (records) => terminalOauthLeg(records, runtime),
  sessions: (records) => sessionsLeg(records, identity),
  zero: (records) => zeroMoveLeg(records),
  zeroSpaces: (records) => zeroMoveLeg(records, { spacesJudgedByRun: true }),
};

async function judge({ leg, skip, emit, recorder: options }) {
  const ex = fakeExchanges();
  const recorder = createTrafficRecorder(runtime, options);
  ex.connect(recorder);
  cleanRun(ex, { skip });
  emit?.(ex);
  const result = legsByName[leg](await recorder.snapshot());
  return { result, ex };
}

const pass = { ok: true };
const fail = (step) => ({ ok: false, step });
const parCounts = (requests, responded, c201, c400) => ({
  "par-requests": requests,
  "par-responded": responded,
  "par-201": c201,
  "par-400": c400,
});
const zeroCounts = {
  "plc-reads": 2,
  "foreign-attempts": 2,
  "foreign-responded": 0,
  "move-writes": 0,
  "unexpected-writes": 0,
  "plc-other": 0,
  "xrpc-unlisted": 0,
};
const bucket = (name, n) => ({ ...zeroCounts, [name]: n });

// --- rows ----------------------------------------------------------------
// `from` names the old test (97439db) and case the row stands for.

const zeroRows = [];
const zero = (id, from, emit, expect, extra = {}) =>
  zeroRows.push({ id, from, leg: "zero", emit, expect, ...extra });

zero(
  "clean-sign-in-passes",
  "zero-write accounting passes a sign-in-shaped clean run",
  undefined,
  pass,
  { counts: zeroCounts },
);
for (const [origin, method] of [
  [runtime.target, "com.atproto.server.createAccount"],
  [runtime.target, "com.atproto.repo.importRepo"],
  [runtime.target, "com.atproto.repo.uploadBlob"],
  [runtime.target, "com.atproto.identity.submitPlcOperation"],
  [runtime.target, "com.atproto.server.activateAccount"],
  [runtime.managed, "com.atproto.identity.requestPlcOperationSignature"],
  [runtime.managed, "com.atproto.identity.signPlcOperation"],
  [runtime.managed, "com.atproto.server.deactivateAccount"],
])
  zero(
    `move-write-${method}`,
    `zero-write accounting: move write ${method}`,
    (ex) => post(ex, `${origin}/xrpc/${method}`),
    fail("await-zero-move-writes"),
    { counts: bucket("move-writes", 1) },
  );
zero(
  "foreign-write-answered",
  "zero-write accounting: foreign putRecord",
  (ex) => post(ex, "https://public.example/xrpc/com.atproto.repo.putRecord"),
  fail("await-zero-move-foreign"),
);
zero(
  "other-did-on-plc",
  "zero-write accounting: another DID's document on the PLC origin",
  (ex) => get(ex, `${runtime.plc}/${otherDid}`),
  fail("await-zero-move-plc"),
);
zero(
  "stray-issuer-write",
  "zero-write accounting: unexpected issuer write",
  (ex) => post(ex, `${runtime.issuer}/other-endpoint`),
  fail("await-zero-move-unexpected"),
);
zero(
  "unlisted-target-read",
  "zero-write accounting: unlisted read on the target",
  (ex) => get(ex, `${runtime.target}/xrpc/com.atproto.sync.getRepo?did=x`),
  fail("await-zero-move-xrpc"),
);

zero(
  "revoke-on-issuer-allowed",
  "only the issuer POST to /oauth/revoke is allowed: issuer POST",
  (ex) => ex.emitRequest(`${runtime.issuer}/oauth/revoke`, "POST"),
  pass,
);
zero(
  "revoke-on-target-refused",
  "only the issuer POST to /oauth/revoke is allowed: target POST",
  (ex) => ex.emitRequest(`${runtime.target}/oauth/revoke`, "POST"),
  fail("await-zero-move-unexpected"),
);
zero(
  "revoke-wrong-method-refused",
  "only the issuer POST to /oauth/revoke is allowed: PUT",
  (ex) => ex.emitRequest(`${runtime.issuer}/oauth/revoke`, "PUT"),
  fail("await-zero-move-unexpected"),
);
zero(
  "fork-origin-post-refused",
  "the old clean run admitted the fork's /moover form post; C2 repair 3 stopped admitting fork-origin writes (outcome changed)",
  (ex) => post(ex, `${forkOrigin}/moover`),
  fail("await-zero-move-unexpected"),
);

zero(
  "plc-document-read-counted",
  "the fixture's own DID-document read is tolerated: answered and response-less reads",
  (ex) => {
    get(ex, documentUrl, { body: "[]" });
    ex.emitRequest(documentUrl);
  },
  pass,
  { skip: ["plc-document"], counts: { "plc-reads": 2, "plc-other": 0 } },
);
for (const [label, url, method] of [
  ["unencoded-did", `${runtime.plc}/${did}`, "GET"],
  ["audit-path", `${documentUrl}/log/audit`, "GET"],
  ["other-did", `${runtime.plc}/${encodeURIComponent(otherDid)}`, "GET"],
  ["post-on-document", documentUrl, "POST"],
  ["head-on-document", documentUrl, "HEAD"],
])
  zero(
    `plc-${label}`,
    `the fixture's own DID-document read is the one PLC request tolerated: ${method} ${label}`,
    (ex) => exchange(ex, url, method),
    fail("await-zero-move-plc"),
    { skip: ["plc-document"], counts: { "plc-reads": 0, "plc-other": 1 } },
  );

zero(
  "issuer-email-wrong-method",
  "the issuer email-form branch is the exact POST rule: PUT /auth/email",
  (ex) =>
    exchange(ex, `${runtime.issuer}/auth/email`, "PUT", {
      requestBody: "email=fixture@example.test",
    }),
  fail("await-zero-move-unexpected"),
);
zero(
  "foreign-email-path",
  "foreign attempts fail without responses: foreign POST /auth/email",
  (ex) =>
    ex.emitRequest(
      "https://public.example/auth/email",
      "POST",
      "email=fixture@example.test",
    ),
  fail("await-zero-move-foreign"),
);
zero(
  "foreign-get-without-response",
  "foreign attempts fail without responses: foreign non-XRPC GET",
  (ex) => ex.emitRequest("https://public.example/health"),
  fail("await-zero-move-foreign"),
  { counts: bucket("foreign-attempts", 3) },
);

zero(
  "lone-footer",
  "the hosted-shaped clean run: one response-less footer request",
  (ex) => ex.emitRequest(footerImageUrl),
  pass,
  {
    skip: ["footer"],
    counts: { "foreign-attempts": 1, "foreign-responded": 0 },
  },
);
zero(
  "typeahead-and-reload-footer",
  "the hosted-shaped clean run: typeahead query and a reload repeating the footer",
  (ex) => {
    ex.emitRequest(typeaheadUrl);
    ex.emitRequest(footerImageUrl);
    ex.emitRequest(footerSponsorUrl);
  },
  pass,
  { counts: { "foreign-attempts": 5, "foreign-responded": 0 } },
);
for (const [label, url] of [
  ["footer-image", footerImageUrl],
  ["footer-sponsor", footerSponsorUrl],
  ["typeahead", typeaheadUrl],
])
  zero(
    `tolerated-foreign-answered-${label}`,
    `a foreign request fails unless it stays response-less: answered ${label}`,
    (ex) => get(ex, url),
    fail("await-zero-move-foreign"),
    { counts: { "foreign-responded": 1 } },
  );
for (const [url, method] of [
  ["https://public.example/health", "GET"],
  ["https://cdn.bsky.app/img/avatar/plain/x", "GET"],
  ["https://avatars.invalid/x", "GET"],
  ["https://storage.ko-fi.com/cdn/kofi2.png", "GET"],
  ["https://github.com/sponsors/someone-else/button", "GET"],
  ["https://storage.ko-fi.com/cdn/kofi1.png", "HEAD"],
  ["https://typeahead.waow.tech/xrpc/app.bsky.actor.searchActors?q=x", "GET"],
  ["https://xrpc.invalid/xrpc/com.pdsmoover.backup.describeServer", "GET"],
  ["https://xrpc.invalid/health", "GET"],
])
  zero(
    `unlisted-foreign-${method}-${url}`,
    `a foreign request fails unless it stays response-less: unlisted ${method} ${url}`,
    (ex) => ex.emitRequest(url, method),
    fail("await-zero-move-foreign"),
    { counts: { "foreign-responded": 0 } },
  );
for (const url of [
  "https://public.example/xrpc/com.atproto.repo.putRecord",
  footerImageUrl,
  "https://typeahead.waow.tech/xrpc/app.bsky.actor.searchActorsTypeahead",
  "https://xrpc.invalid/xrpc/com.pdsmoover.pds.getPds",
  "https://xrpc.invalid/xrpc/com.pdsmoover.backup.recordMigration",
])
  zero(
    `foreign-write-${url}`,
    `a foreign request fails unless it stays response-less: foreign write ${url}`,
    (ex) => ex.emitRequest(url, "POST"),
    fail("await-zero-move-foreign"),
  );

const directoryMethods = [
  "com.pdsmoover.pds.getPds",
  "com.pdsmoover.pds.listPds",
  "com.pdsmoover.pds.searchPds",
];
zero(
  "directory-reads-admitted",
  "the directory reads are admitted at the configured directory origin",
  (ex) => {
    for (const method of directoryMethods)
      ex.emitRequest(`https://xrpc.invalid/xrpc/${method}?q=x`);
  },
  pass,
  {
    counts: {
      "foreign-attempts": 2 + directoryMethods.length,
      "foreign-responded": 0,
      "xrpc-unlisted": 0,
    },
  },
);
zero(
  "directory-read-answered",
  "the directory reads: an answered directory read is a foreign response",
  (ex) => get(ex, "https://xrpc.invalid/xrpc/com.pdsmoover.pds.listPds"),
  fail("await-zero-move-foreign"),
);
for (const method of directoryMethods)
  zero(
    `directory-method-at-fork-origin-${method}`,
    `the directory reads are never admitted at the fork origin: ${method}`,
    (ex) => get(ex, `${forkOrigin}/xrpc/${method}`),
    fail("await-zero-move-xrpc"),
    { counts: { "xrpc-unlisted": 1 } },
  );

// The old Spaces-probe-pair rows (a probe's status set, body, repetition and
// listSpaces query) moved to evaluateSpacesAdmission, whose rows live in
// outgoing-moover-traffic.test.mjs. What stays here: a Space request on any
// other origin or method, and that the zero-move buckets leave the three
// admitted Space kinds to that admission.
const spacePost = "/xrpc/com.atproto.space.authorizeSpaceSync";
for (const origin of [runtime.issuer])
  zero(
    `space-post-on-${origin}`,
    "a Spaces probe that is not exactly the admitted pair: another sandbox origin is a move write",
    (ex) =>
      post(ex, `${origin}${spacePost}`, { requestBody: "{}", status: 401 }),
    fail("await-zero-move-writes"),
    { counts: { "move-writes": 1 } },
  );
zero(
  "space-post-foreign",
  "a Spaces probe that is not exactly the admitted pair: a foreign origin fails as foreign",
  (ex) =>
    post(ex, `https://public.example${spacePost}`, {
      requestBody: "{}",
      status: 401,
    }),
  fail("await-zero-move-foreign"),
);
for (const origin of [runtime.target, runtime.issuer])
  zero(
    `list-spaces-on-${origin}`,
    "a Spaces probe that is not exactly the admitted pair: listSpaces on another sandbox origin is an unlisted read",
    (ex) => get(ex, `${origin}/xrpc/com.atproto.space.listSpaces?limit=1`),
    fail("await-zero-move-xrpc"),
    { counts: { "xrpc-unlisted": 1 } },
  );
zero(
  "other-space-read",
  "a Spaces probe that is not exactly the admitted pair: another Spaces method (GET)",
  (ex) =>
    get(
      ex,
      `${runtime.managed}/xrpc/com.atproto.space.exportSpaceMeta?limit=0`,
    ),
  fail("await-zero-move-xrpc"),
);
zero(
  "other-space-write",
  "a Spaces probe that is not exactly the admitted pair: another Spaces method (POST)",
  (ex) =>
    post(ex, `${runtime.managed}/xrpc/com.atproto.space.importSpaceMeta`, {
      requestBody: "{}",
    }),
  fail("await-zero-move-writes"),
);
const emitAllSpaceKinds = (ex) => {
  post(ex, `${runtime.managed}${spacePost}`, {
    requestBody: "{}",
    status: 200,
  });
  get(ex, `${runtime.managed}/xrpc/com.atproto.space.listSpaces?limit=0`, {
    status: 200,
  });
  post(ex, `${runtime.target}${spacePost}`, { requestBody: "", status: 400 });
};
zeroRows.push({
  id: "admitted-space-kinds-pass-when-the-run-judges-them",
  from: "moved: with the caller's statement that spacesLeg judges them, the three admitted Space kinds are not counted in a zero-move bucket",
  leg: "zeroSpaces",
  emit: emitAllSpaceKinds,
  expect: pass,
  counts: zeroCounts,
});
zero(
  "space-kinds-refused-by-default",
  "M1/M3: with no statement that a Spaces judge follows, all three admitted Space kinds are refused",
  emitAllSpaceKinds,
  fail("await-zero-move-spaces"),
  { counts: zeroCounts },
);
zero(
  "space-managed-post-refused-by-default",
  "M1/m2: the sign-in's managed Spaces probe (also a control-shaped run) is refused by default",
  (ex) =>
    post(ex, `${runtime.managed}${spacePost}`, {
      requestBody: "{}",
      status: 200,
    }),
  fail("await-zero-move-spaces"),
);
zero(
  "space-managed-read-refused-by-default",
  "M1: the managed listSpaces read is refused by default",
  (ex) =>
    get(ex, `${runtime.managed}/xrpc/com.atproto.space.listSpaces?limit=0`, {
      status: 200,
    }),
  fail("await-zero-move-spaces"),
);
zero(
  "space-target-post-refused-by-default",
  "M3: the destination probe is refused by default (it reaches the departure otherwise)",
  (ex) =>
    post(ex, `${runtime.target}${spacePost}`, { requestBody: "", status: 400 }),
  fail("await-zero-move-spaces"),
);

for (const [step, name, emit] of [
  [
    "await-zero-move-foreign",
    "foreign-attempts",
    (ex) => ex.emitRequest("https://public.example/health"),
  ],
  [
    "await-zero-move-foreign",
    "foreign-responded",
    (ex) => get(ex, footerImageUrl),
  ],
  [
    "await-zero-move-writes",
    "move-writes",
    (ex) => post(ex, `${runtime.target}/xrpc/com.atproto.server.createAccount`),
  ],
  [
    "await-zero-move-unexpected",
    "unexpected-writes",
    (ex) => post(ex, `${runtime.issuer}/other-endpoint`),
  ],
  [
    "await-zero-move-plc",
    "plc-other",
    (ex) => get(ex, `${runtime.plc}/${otherDid}`),
  ],
  [
    "await-zero-move-xrpc",
    "xrpc-unlisted",
    (ex) => get(ex, `${runtime.target}/xrpc/com.atproto.sync.getRepo?did=x`),
  ],
])
  zero(
    `bucket-${name}`,
    `each zero-move assertion reports its own step token and every bucket count: ${name}`,
    emit,
    fail(step),
    { counts: { [name]: zeroCounts[name] + 1 } },
  );

zero(
  "late-session-read-clean",
  "the final accounting still classifies late traffic: an allowed late read",
  (ex) => get(ex, sessionUrl),
  pass,
);
zero(
  "late-foreign-attempt",
  "the final accounting still classifies late traffic: a response-less foreign attempt",
  (ex) => ex.emitRequest("https://public.example/favicon.ico"),
  fail("await-zero-move-foreign"),
);
zero(
  "late-unexpected-write",
  "the final accounting still classifies late traffic: a responding unexpected write",
  (ex) => post(ex, `${runtime.issuer}/auth/resend`),
  fail("await-zero-move-unexpected"),
);

const oauthRows = [];
const oauth = (id, from, leg, emit, expect, extra = {}) =>
  oauthRows.push({ id, from, leg, emit, expect, ...extra });

oauth(
  "oauth-clean",
  "terminal OAuth evidence on the clean run",
  "oauth",
  undefined,
  pass,
  {
    counts: { ...parCounts(2, 2, 1, 1), "code-grants": 1 },
  },
);
oauth(
  "code-exchange-after-nonce-challenge",
  "terminal OAuth evidence returns the completed code exchange after a DPoP nonce challenge",
  "oauth",
  (ex) => {
    emitCodeExchange(ex, { status: 400, body: '{"error":"use_dpop_nonce"}' });
    emitCodeExchange(ex);
  },
  pass,
  { skip: ["token"] },
);
oauth(
  "par-answered-200",
  "terminal OAuth evidence requires each leg: PAR answered, but not 201",
  "oauth",
  (ex) => emitPar(ex, { status: 200 }),
  fail("await-par-challenge-shape"),
  { skip: ["par"] },
);
oauth(
  "par-response-less",
  "terminal OAuth evidence requires each leg: PAR issued but response-less",
  "oauth",
  (ex) => emitPar(ex, { respond: false }),
  fail("await-par-leg"),
  { skip: ["par"] },
);
oauth(
  "callback-missing",
  "terminal OAuth evidence requires each leg: callback missing",
  "oauth",
  undefined,
  fail("await-callback-leg"),
  { skip: ["callback"] },
);
oauth(
  "callback-500",
  "terminal OAuth evidence requires each leg: callback answered 500",
  "oauth",
  undefined,
  fail("await-callback-leg"),
  {
    skip: ["callback"],
    afterClean: (ex) => openLoad(ex, "/oauth/callback?code=z", 500),
  },
);
oauth(
  "callback-on-another-origin",
  "new: a callback path answered by another origin is not the fork's callback",
  "oauth",
  undefined,
  fail("await-callback-leg"),
  {
    skip: ["callback"],
    afterClean: (ex) => get(ex, `${runtime.issuer}/oauth/callback?code=z`),
  },
);
oauth(
  "callback-by-post",
  "new: a POST to the fork's callback path is not the callback GET",
  "oauth",
  undefined,
  fail("await-callback-leg"),
  {
    skip: ["callback"],
    afterClean: (ex) => post(ex, `${forkOrigin}/oauth/callback?code=z`),
  },
);
oauth(
  "callback-response-less",
  "terminal OAuth evidence requires each leg: callback issued but never answered",
  "oauth",
  undefined,
  fail("await-callback-leg"),
  {
    skip: ["callback"],
    afterClean: (ex) =>
      ex.emitRequest(`${forkOrigin}/oauth/callback?code=z`, "GET"),
  },
);
for (const [id, label, emit] of [
  [
    "refresh-grant-is-not-a-code-exchange",
    "a refresh_token grant is not the authorization_code exchange",
    (ex) => emitCodeExchange(ex, { grant: "refresh_token" }),
  ],
  [
    "only-nonce-challenge",
    "only a nonce challenge",
    (ex) =>
      emitCodeExchange(ex, { status: 400, body: '{"error":"use_dpop_nonce"}' }),
  ],
  [
    "invalid-grant",
    "400 invalid_grant",
    (ex) =>
      emitCodeExchange(ex, {
        status: 400,
        body: '{"error":"invalid_grant"}',
      }),
  ],
  [
    "wrong-subject",
    "a challenge, then a token naming another DID",
    (ex) => {
      emitCodeExchange(ex, { status: 400, body: '{"error":"use_dpop_nonce"}' });
      emitCodeExchange(ex, {
        body: JSON.stringify({ sub: otherDid, token_type: "DPoP" }),
      });
    },
  ],
  [
    "no-proof",
    "an exchange without a DPoP proof",
    (ex) => emitCodeExchange(ex, { dpop: false }),
  ],
  [
    "response-less",
    "a response-less exchange",
    (ex) => emitCodeExchange(ex, { respond: false }),
  ],
])
  oauth(
    `code-${id}`,
    `terminal OAuth evidence requires each leg: ${label}`,
    "oauth",
    emit,
    fail("await-code-exchange-leg"),
    { skip: ["token"] },
  );

for (const [label, scope] of [
  ["none", "atproto identity:*"],
  ["narrower", "atproto space:com.example.room?authority=*&action=read_self"],
  ["unnamed", undefined],
])
  oauth(
    `code-space-scope-${label}`,
    "a sign-in that was not granted the Space permission fails, because the managed PDS answers the Spaces reads",
    "oauth",
    (ex) =>
      emitCodeExchange(ex, {
        body: JSON.stringify({ sub: did, token_type: "DPoP", scope }),
      }),
    fail("await-code-exchange-spaces-scope"),
    { skip: ["token"] },
  );

const par = (id, from, emit, expect, extra = {}) =>
  oauthRows.push({
    id,
    from,
    leg: "par",
    emit,
    expect,
    skip: ["par"],
    ...extra,
  });
par(
  "par-hosted-shape",
  "the PAR leg: the hosted shape, one challenge then 201",
  (ex) => {
    emitPar(ex, { challenge: true });
    emitPar(ex);
  },
  pass,
  { counts: parCounts(2, 2, 1, 1) },
);
par(
  "par-unchallenged",
  "the PAR leg: an unchallenged 201 alone",
  (ex) => emitPar(ex),
  pass,
);
par(
  "par-two-challenges",
  "the PAR leg: two challenges before the 201",
  (ex) => {
    emitPar(ex, { challenge: true });
    emitPar(ex, { challenge: true });
    emitPar(ex);
  },
  fail("await-par-challenge-shape"),
  { counts: parCounts(3, 3, 1, 2) },
);
for (const [label, token, emit] of [
  [
    "503 then 201",
    "await-par-challenge-shape",
    (ex) => {
      emitPar(ex, { status: 503 });
      emitPar(ex);
    },
  ],
  [
    "bare 400 without nonce then 201",
    "await-par-challenge-nonce",
    (ex) => {
      emitPar(ex, { status: 400 });
      emitPar(ex);
    },
  ],
  [
    "201 then 401",
    "await-par-challenge-nonce",
    (ex) => {
      emitPar(ex);
      emitPar(ex, { status: 401 });
    },
  ],
  [
    "201 then 201",
    "await-par-challenge-shape",
    (ex) => {
      emitPar(ex);
      emitPar(ex);
    },
  ],
  [
    "only challenges",
    "await-par-challenge-shape",
    (ex) => {
      emitPar(ex, { challenge: true });
      emitPar(ex, { challenge: true });
    },
  ],
  [
    "response-less attempt then 201",
    "await-par-challenge-shape",
    (ex) => {
      emitPar(ex, { respond: false });
      emitPar(ex);
    },
  ],
  [
    "response-less only",
    "await-par-leg",
    (ex) => emitPar(ex, { respond: false }),
  ],
  [
    "proof-less challenge",
    "await-par-leg",
    (ex) => {
      emitPar(ex, { challenge: true, dpop: false });
      emitPar(ex);
    },
  ],
  [
    "proof-less retry",
    "await-par-leg",
    (ex) => {
      emitPar(ex, { challenge: true });
      emitPar(ex, { dpop: false });
    },
  ],
])
  par(`par-${label}`, `the PAR leg: ${label}`, emit, fail(token));
par(
  "par-unpaired-counts",
  "the PAR leg: the counts still show an unpaired attempt",
  (ex) => {
    emitPar(ex, { respond: false });
    emitPar(ex);
  },
  fail("await-par-challenge-shape"),
  { counts: parCounts(2, 1, 1, 0) },
);
par(
  "par-challenge-unreadable",
  "a PAR rejection that cannot be classified: the body was already gone",
  (ex) => {
    issuerPost(ex, "/oauth/par", { ...nonceChallenge, unreadable: true });
    emitPar(ex);
  },
  fail("await-par-challenge-read"),
  { counts: parCounts(2, 2, 1, 1) },
);
par(
  "par-challenge-pending",
  "a PAR rejection that cannot be classified: the body read never settles, within the budget",
  (ex) => {
    issuerPost(ex, "/oauth/par", { ...nonceChallenge, pending: true });
    emitPar(ex);
  },
  fail("await-par-challenge-read"),
  { recorder: { rejectionReadBudgetMs: 20 } },
);
par(
  "par-challenge-without-nonce-header",
  "a PAR rejection that cannot be classified: the right body without a nonce header",
  (ex) => {
    issuerPost(ex, "/oauth/par", { ...nonceChallenge, responseHeaders: {} });
    emitPar(ex);
  },
  fail("await-par-challenge-nonce"),
);
for (const body of ['{"error":"invalid_request"}', "not json", ""])
  par(
    `par-nonce-header-alone-${JSON.stringify(body)}`,
    `a PAR rejection that cannot be classified: a nonce header alone is not a challenge (${JSON.stringify(body)})`,
    (ex) => {
      issuerPost(ex, "/oauth/par", { ...nonceChallenge, body });
      emitPar(ex);
    },
    fail("await-par-challenge-shape"),
    { counts: parCounts(2, 2, 1, 1) },
  );
par(
  "par-survives-navigations",
  "the PAR challenge is classified on arrival and survives the sign-in navigations: both PARs, then a navigation, then the code exchange",
  (ex) => {
    emitPar(ex, { challenge: true });
    emitPar(ex);
    ex.navigate();
  },
  pass,
);

const sessionRows = [];
const session = (id, from, emit, expect, extra = {}) =>
  sessionRows.push({
    id,
    from,
    leg: "sessions",
    emit,
    expect,
    skip: ["session"],
    ...extra,
  });
session(
  "session-hosted-shape",
  "session evidence: one nonce challenge before the accepted 200 (the clean run)",
  (ex) => {
    emitSession(ex, { challenge: true });
    emitSession(ex);
  },
  pass,
);
const managedDescribeUrl = `${runtime.managed}/xrpc/com.atproto.server.describeServer`;
for (const [label, emit] of [
  [
    "managed describeServer before the session reads",
    (ex) => {
      get(ex, managedDescribeUrl);
      emitSession(ex, { challenge: true });
      emitSession(ex);
    },
  ],
  [
    "managed describeServer between the session reads",
    (ex) => {
      emitSession(ex, { challenge: true });
      get(ex, managedDescribeUrl);
      emitSession(ex);
    },
  ],
  [
    "managed describeServer after the session reads",
    (ex) => {
      emitSession(ex, { challenge: true });
      emitSession(ex);
      get(ex, managedDescribeUrl);
    },
  ],
  [
    "a managed HEAD of the session path",
    (ex) => {
      emitSession(ex, { challenge: true });
      exchange(ex, sessionUrl, "HEAD", {});
      emitSession(ex);
    },
  ],
])
  session(
    `session-reads-only-judged-${label}`,
    `session leg judges only GET ${"getSession"} reads; ${label}`,
    emit,
    pass,
  );
for (const [label, emit] of [
  [
    "challenge then two 200s",
    (ex) => {
      emitSession(ex, { challenge: true });
      emitSession(ex);
      emitSession(ex);
      ex.navigate();
    },
  ],
  [
    "challenge then one 200",
    (ex) => {
      emitSession(ex, { challenge: true });
      emitSession(ex);
    },
  ],
  [
    "two 200s alone",
    (ex) => {
      emitSession(ex);
      emitSession(ex);
    },
  ],
  ["one 200 alone", (ex) => emitSession(ex)],
])
  session(
    `session-ok-${label}`,
    `session evidence tolerates: ${label}`,
    emit,
    pass,
  );
for (const [label, emit] of [
  [
    "two 401 challenges then 200",
    (ex) => {
      emitSession(ex, { challenge: true });
      emitSession(ex, { challenge: true });
      emitSession(ex);
    },
  ],
  [
    "200 then 401",
    (ex) => {
      emitSession(ex);
      emitSession(ex, { challenge: true });
    },
  ],
  [
    "bare 401 without nonce then 200",
    (ex) => {
      emitSession(ex, { status: 401, body: { error: "use_dpop_nonce" } });
      emitSession(ex);
    },
  ],
  [
    "challenge, 200, then a second challenge",
    (ex) => {
      emitSession(ex, { challenge: true });
      emitSession(ex);
      emitSession(ex, { challenge: true });
    },
  ],
  [
    "challenge, 200, then a 500",
    (ex) => {
      emitSession(ex, { challenge: true });
      emitSession(ex);
      emitSession(ex, { status: 500, body: { error: "InternalServerError" } });
    },
  ],
  [
    "challenge, 200, then a response-less read",
    (ex) => {
      emitSession(ex, { challenge: true });
      emitSession(ex);
      emitSession(ex, { respond: false });
    },
  ],
  [
    "500 then 200",
    (ex) => {
      emitSession(ex, { status: 500, body: { error: "InternalServerError" } });
      emitSession(ex);
    },
  ],
  [
    "403 then 200",
    (ex) => {
      emitSession(ex, { status: 403, body: { error: "Forbidden" } });
      emitSession(ex);
    },
  ],
  [
    "non-nonce 401 then 200",
    (ex) => {
      emitSession(ex, { status: 401, body: { error: "InvalidToken" } });
      emitSession(ex);
    },
  ],
  ["only a challenge", (ex) => emitSession(ex, { challenge: true })],
  ["only a 500", (ex) => emitSession(ex, { status: 500 })],
  ["response-less read", (ex) => emitSession(ex, { respond: false })],
])
  session(
    `session-refused-${label}`,
    `session evidence fails at the accepted-read step: ${label}`,
    emit,
    fail("await-session-accepted"),
  );
session(
  "session-challenge-by-header-alone",
  "the session challenge is classified on arrival and its header alone identifies it: unreadable body, header present",
  (ex) => {
    emitSession(ex, { challenge: true, unreadable: true });
    emitSession(ex);
  },
  pass,
);
session(
  "session-challenge-without-header-or-body",
  "the session challenge's header alone identifies it: no header and no readable body",
  (ex) => {
    const request = ex.emitRequest(sessionUrl, "GET", "", proof);
    ex.emitResponse(request, {
      status: 401,
      headers: { "dpop-nonce": "synthetic-nonce" },
      unreadable: true,
    });
    emitSession(ex);
  },
  fail("await-session-accepted"),
);
session(
  "session-no-proof",
  "session evidence: a proof-less accepted read fails at the header",
  (ex) => emitSession(ex, { dpop: false }),
  fail("await-session-dpop-header"),
);
for (const override of [{ did: otherDid }, { handle: "other.bsky.social" }]) {
  const label = Object.keys(override)[0];
  session(
    `session-foreign-${label}`,
    `session evidence: a 200 naming another ${label} fails at the body read`,
    (ex) => emitSession(ex, { body: { ...identity, ...override } }),
    fail("await-session-body-read"),
  );
  session(
    `session-later-foreign-${label}`,
    `session evidence: a later 200 naming another ${label} after a challenge and a good 200`,
    (ex) => {
      emitSession(ex, { challenge: true });
      emitSession(ex);
      emitSession(ex, { body: { ...identity, ...override } });
    },
    fail("await-session-body-read"),
  );
}
session(
  "session-body-survives-navigation",
  "session evidence: the bodies are read when they arrive, so a navigation after the reads does not lose them",
  (ex) => {
    emitSession(ex);
    ex.navigate();
  },
  pass,
);
// New with managed 0.6.0: the first-challenge-then-200s rule holds per document
// load, because every reload is a fresh load of the fork.
session(
  "session-second-load-challenged-once",
  "new (plan 012 §1.1): the rule holds per document load: a reload is challenged once, then 200s",
  (ex) => {
    emitSession(ex);
    openLoad(ex, "/moover");
    emitSession(ex, { challenge: true });
    emitSession(ex);
  },
  pass,
);
session(
  "session-second-load-two-challenges",
  "new: a reload challenged twice fails",
  (ex) => {
    emitSession(ex);
    openLoad(ex, "/moover");
    emitSession(ex, { challenge: true });
    emitSession(ex, { challenge: true });
    emitSession(ex);
  },
  fail("await-session-accepted"),
);
session(
  "session-second-load-no-success",
  "new: a reload whose only read is a rejection fails",
  (ex) => {
    emitSession(ex);
    openLoad(ex, "/moover");
    emitSession(ex, { status: 403, body: { error: "Forbidden" } });
  },
  fail("await-session-accepted"),
);
session(
  "session-second-load-foreign-identity",
  "new: a reload's 200 naming another DID fails at the body read",
  (ex) => {
    emitSession(ex);
    openLoad(ex, "/moover");
    emitSession(ex, { body: { ...identity, did: otherDid } });
  },
  fail("await-session-body-read"),
);
session(
  "session-body-gone-when-read",
  "session evidence: a 200 whose body was already gone fails at the body read",
  (ex) => emitSession(ex, { unreadable: true }),
  fail("await-session-body-read"),
);
session(
  "session-body-without-identity",
  "session evidence: a 200 whose body names no identity fails at the body read",
  (ex) => emitSession(ex, { body: "not an identity" }),
  fail("await-session-body-read"),
);
session(
  "session-read-on-the-target-origin",
  "new: a getSession answered by the move target is not the managed session",
  (ex) =>
    get(ex, `${runtime.target}/xrpc/com.atproto.server.getSession`, {
      body: JSON.stringify(identity),
    }),
  fail("await-session-accepted"),
);
session(
  "session-read-by-head",
  "new: a HEAD of getSession is not a session read",
  (ex) => exchange(ex, sessionUrl, "HEAD", { headers: proof }),
  fail("await-session-accepted"),
);
session(
  "session-no-read-at-all",
  "new: a run with no session read fails",
  undefined,
  fail("await-session-accepted"),
);

const rows = [...zeroRows, ...oauthRows, ...sessionRows];

for (const row of rows)
  test(`row ${row.id}`, async () => {
    const ex = fakeExchanges();
    const recorder = createTrafficRecorder(runtime, row.recorder);
    ex.connect(recorder);
    cleanRun(ex, { skip: row.skip });
    row.afterClean?.(ex);
    row.emit?.(ex);
    const result = legsByName[row.leg](await recorder.snapshot());
    assert.equal(result.ok, row.expect.ok, JSON.stringify(result));
    if (!row.expect.ok) {
      assert.equal(result.step, row.expect.step);
      assert.ok(isStepToken(result.step));
    }
    for (const [name, n] of Object.entries(row.counts ?? {}))
      assert.equal(result.counts[name], n, `count ${name}`);
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.counts));
  });

test("a clean sign-in passes every leg and reads nothing from a document that was already gone", async () => {
  for (const leg of ["oauth", "sessions", "zero"]) {
    const { result, ex } = await judge({ leg });
    assert.equal(result.ok, true, leg);
    assert.equal(ex.lateBodyReads, 0, leg);
  }
});

test("the rows cover every step token a leg can fail at", () => {
  const steps = new Set(
    rows.filter((row) => !row.expect.ok).map((row) => row.expect.step),
  );
  assert.deepEqual([...steps].sort(), [
    "await-callback-leg",
    "await-code-exchange-leg",
    "await-code-exchange-spaces-scope",
    "await-par-challenge-nonce",
    "await-par-challenge-read",
    "await-par-challenge-shape",
    "await-par-leg",
    "await-session-accepted",
    "await-session-body-read",
    "await-session-dpop-header",
    "await-zero-move-foreign",
    "await-zero-move-plc",
    "await-zero-move-spaces",
    "await-zero-move-unexpected",
    "await-zero-move-writes",
    "await-zero-move-xrpc",
  ]);
});

test("row ids are unique", () => {
  const ids = rows.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
});

test("a result without a failed rule has no step, and a harness defect is not a failed rule", () => {
  const clean = zeroMoveLeg([]);
  assert.deepEqual(Object.keys(clean), ["ok", "counts"]);
  assert.throws(() => zeroMoveLeg(null), TypeError);
});

test("the legs read the records and nothing else", () => {
  const source = readFileSync(
    new URL("./outgoing-moover-legs.mjs", import.meta.url),
    "utf8",
  );
  for (const forbidden of [
    /\.text\(/,
    /\.json\(/,
    /\.headerValue\(/,
    /\.postData\(/,
    /\bpage\b/,
    /\bawait\s/,
    /\basync\b/,
    /\bfetch\(/,
  ])
    assert.doesNotMatch(source, forbidden, String(forbidden));
});

// === C4b: refresh, resource nonce, Spaces counts, head, control ===========
// Rows below drive the real recorder with fake request and response objects,
// as the carried rows do, from scenarios that are not the sign-in clean run.

const authorized = { ...proof, authorization: "DPoP synthetic-token" };
const spaceUrl = (origin, method, query = "") =>
  `${origin}/xrpc/com.atproto.space.${method}${query}`;
const rejection = (error) => JSON.stringify({ error, message: "refused" });

// One fork document load that holds a session, then its Spaces requests.
// Each part can be changed or dropped by name.
function sessionLoad(
  ex,
  recorder,
  {
    path = "/moover",
    challenge = false,
    post = {},
    read = {},
    target = null,
  } = {},
) {
  ex.navigate();
  openLoad(ex, path);
  if (challenge) emitSession(ex, { challenge: true });
  emitSession(ex);
  if (post !== null) {
    const { url = spaceUrl(runtime.managed, "authorizeSpaceSync"), ...answer } =
      post;
    exchange(ex, url, "POST", {
      requestBody: "{}",
      headers: authorized,
      status: 400,
      body: rejection("InvalidRequest"),
      ...answer,
    });
  }
  if (read !== null) {
    const {
      url = spaceUrl(runtime.managed, "listSpaces", "?limit=1"),
      ...answer
    } = read;
    exchange(ex, url, "GET", {
      headers: authorized,
      status: 200,
      body: noSpaces,
      ...answer,
    });
  }
  if (target !== null) {
    recorder.markDestinationChosen();
    const { url = spaceUrl(runtime.target, "authorizeSpaceSync"), ...answer } =
      target;
    exchange(ex, url, "POST", {
      requestBody: "{}",
      status: 400,
      body: rejection("InvalidRequest"),
      ...answer,
    });
  }
}

function resumeRefresh(ex, { challenge = false, grant = {} } = {}) {
  if (challenge)
    issuerPost(ex, "/oauth/token", {
      requestBody: "grant_type=refresh_token&refresh_token=z",
      ...nonceChallenge,
    });
  emitCodeExchange(ex, { grant: "refresh_token", ...grant });
}

// The whole main run on managed 0.6.0, in the order of plan 012 section 1.1:
// the sign-in, the callback load with the destination probe, the resume
// reload, then the reload after the idle that refreshes the token.
function mainRun(ex, recorder, { refresh = {}, last = {} } = {}) {
  cleanRun(ex);
  // The callback document already holds the session (cleanRun); its Spaces
  // requests and the destination probe follow.
  exchange(ex, spaceUrl(runtime.managed, "authorizeSpaceSync"), "POST", {
    requestBody: "{}",
    headers: authorized,
    status: 400,
    body: rejection("InvalidRequest"),
  });
  exchange(ex, spaceUrl(runtime.managed, "listSpaces", "?limit=1"), "GET", {
    headers: authorized,
    status: 200,
    body: noSpaces,
  });
  recorder.markDestinationChosen();
  exchange(ex, spaceUrl(runtime.target, "authorizeSpaceSync"), "POST", {
    requestBody: "{}",
    status: 400,
    body: rejection("InvalidRequest"),
  });
  sessionLoad(ex, recorder);
  markResume(recorder);
  ex.navigate();
  openLoad(ex, "/moover");
  resumeRefresh(ex, { challenge: true, ...refresh });
  emitSession(ex, { challenge: true });
  emitSession(ex);
  exchange(ex, spaceUrl(runtime.managed, "authorizeSpaceSync"), "POST", {
    requestBody: "{}",
    headers: authorized,
    status: 400,
    body: rejection("InvalidRequest"),
  });
  exchange(ex, spaceUrl(runtime.managed, "listSpaces", "?limit=1"), "GET", {
    headers: authorized,
    status: 200,
    body: noSpaces,
  });
  last.emit?.(ex, recorder);
}

const production = {
  resolverOrigins: ["https://resolver.production.invalid"],
  directoryOrigins: ["https://plc.production.invalid"],
};
const baselineHead = {
  managedStatus: "active",
  targetStatus: "not-found",
  head: { cid: "bafyreisynthetic", operation: { type: "plc_operation" } },
};

// The recorder position taken just before the reload after the idle, the way
// the main spec takes it; refreshLeg requires every refresh request after it.
const resumePositions = new WeakMap();
const markResume = (recorder) =>
  resumePositions.set(recorder, recorder.position());
// Where a scenario starts the move, for the rules that apply only inside it.
const transferStarts = new WeakMap();
const markTransfer = (recorder) =>
  transferStarts.set(recorder, recorder.position());
const refreshOf = (records, recorder) =>
  refreshLeg(records, runtime, resumePositions.get(recorder));

const spacesModesByRecorder = new WeakMap();
const legsC4b = {
  refresh: (records, recorder) => refreshOf(records, recorder),
  nonce: (records) => resourceNonceLeg(records),
  spaces: (records, recorder) =>
    spacesLeg(records, recorder.destinationMarks(), {
      transferStartSeq: transferStarts.get(recorder) ?? null,
      spacesMode: spacesModesByRecorder.get(recorder) ?? "no-spaces",
    }),
  resolver: (records) => controlResolverLeg(records, production, runtime),
  directory: (records) => controlDirectoryLeg(records, production, runtime),
};

async function observe(scenario, recorderOptions) {
  const ex = fakeExchanges();
  const recorder = createTrafficRecorder(runtime, recorderOptions);
  ex.connect(recorder);
  scenario(ex, recorder);
  return { records: await recorder.snapshot(), recorder, ex };
}

const rowsC4b = [];
const rowC4b = (id, from, leg, scenario, expect, counts, extra = {}) =>
  rowsC4b.push({ id, from, leg, scenario, expect, counts, ...extra });

// Refresh. Each of these starts from the sign-in, the idle and the reload.
const refreshRun = (refresh, extra) => (ex, recorder) => {
  cleanRun(ex);
  markResume(recorder);
  ex.navigate();
  openLoad(ex, "/moover");
  refresh?.(ex);
  extra?.(ex, recorder);
};
const refreshCounts = (grants, challenges) => ({
  "refresh-grants": grants,
  "token-nonce-challenges": challenges,
});
rowC4b(
  "refresh-one-grant",
  "new: exactly one 200 refresh_token grant with DPoP and the fixture sub",
  "refresh",
  refreshRun((ex) => resumeRefresh(ex)),
  pass,
  refreshCounts(1, 0),
);
rowC4b(
  "refresh-after-one-nonce-challenge",
  "new: one use_dpop_nonce challenge may precede the grant",
  "refresh",
  refreshRun((ex) => resumeRefresh(ex, { challenge: true })),
  pass,
  refreshCounts(1, 1),
);
rowC4b(
  "refresh-absent",
  "new: no refresh_token request at all fails",
  "refresh",
  refreshRun(),
  fail("await-refresh-leg"),
  refreshCounts(0, 0),
);
rowC4b(
  "refresh-two-challenges",
  "new: two challenges before the grant fail",
  "refresh",
  refreshRun((ex) => {
    for (let challenges = 0; challenges < 2; challenges += 1)
      issuerPost(ex, "/oauth/token", {
        requestBody: "grant_type=refresh_token&refresh_token=z",
        ...nonceChallenge,
      });
    emitCodeExchange(ex, { grant: "refresh_token" });
  }),
  fail("await-refresh-challenge-shape"),
  refreshCounts(1, 2),
);
rowC4b(
  "refresh-after-a-401-nonce-challenge",
  "new: a 401 use_dpop_nonce before the grant is not the admitted 400",
  "refresh",
  refreshRun((ex) => {
    issuerPost(ex, "/oauth/token", {
      requestBody: "grant_type=refresh_token&refresh_token=z",
      ...nonceChallenge,
      status: 401,
    });
    emitCodeExchange(ex, { grant: "refresh_token" });
  }),
  fail("await-refresh-challenge-shape"),
  refreshCounts(1, 1),
);
rowC4b(
  "refresh-two-grants",
  "new: a second 200 refresh grant fails",
  "refresh",
  refreshRun((ex) => {
    resumeRefresh(ex);
    resumeRefresh(ex);
  }),
  fail("await-refresh-challenge-shape"),
  refreshCounts(2, 0),
);
rowC4b(
  "refresh-rejected-only",
  "new: a refresh that was only rejected fails",
  "refresh",
  refreshRun((ex) =>
    emitCodeExchange(ex, { grant: "refresh_token", status: 401, body: "{}" }),
  ),
  fail("await-refresh-challenge-shape"),
  refreshCounts(0, 0),
);
rowC4b(
  "refresh-response-less",
  "new: a response-less refresh fails",
  "refresh",
  refreshRun((ex) =>
    emitCodeExchange(ex, { grant: "refresh_token", respond: false }),
  ),
  fail("await-refresh-challenge-shape"),
  refreshCounts(0, 0),
);
rowC4b(
  "refresh-without-proof",
  "new: a 200 refresh grant without a DPoP proof fails",
  "refresh",
  refreshRun((ex) =>
    emitCodeExchange(ex, { grant: "refresh_token", dpop: false }),
  ),
  fail("await-refresh-dpop-header"),
  refreshCounts(0, 0),
);
rowC4b(
  "refresh-without-the-space-permission",
  "new: a refresh grant that lost the Space permission fails",
  "refresh",
  refreshRun((ex) =>
    emitCodeExchange(ex, {
      grant: "refresh_token",
      body: JSON.stringify({ sub: did, scope: "atproto" }),
    }),
  ),
  fail("await-refresh-spaces-scope"),
  refreshCounts(1, 0),
);
rowC4b(
  "refresh-for-another-subject",
  "new: a 200 refresh grant for another sub fails",
  "refresh",
  refreshRun((ex) =>
    emitCodeExchange(ex, {
      grant: "refresh_token",
      body: JSON.stringify({ sub: otherDid }),
    }),
  ),
  fail("await-refresh-subject"),
  refreshCounts(0, 0),
);
rowC4b(
  "refresh-then-new-code-grant",
  "new: an authorization_code grant after the refresh fails",
  "refresh",
  refreshRun((ex) => {
    resumeRefresh(ex);
    emitCodeExchange(ex);
  }),
  fail("await-refresh-no-code-grant"),
  refreshCounts(1, 0),
);
rowC4b(
  "refresh-code-grant-before-is-the-sign-in",
  "new: the sign-in's own code grant precedes the refresh and is not a new one",
  "refresh",
  refreshRun((ex) => resumeRefresh(ex)),
  pass,
);
rowC4b(
  "refresh-token-challenges-count-the-endpoint",
  "new: the code exchange challenge counts toward token-nonce-challenges",
  "refresh",
  refreshRun((ex) => {
    // A challenge to the sign-in's own code exchange, earlier in the run.
    issuerPost(ex, "/oauth/token", {
      requestBody: "grant_type=authorization_code&code=y",
      ...nonceChallenge,
    });
    resumeRefresh(ex, { challenge: true });
  }),
  pass,
  refreshCounts(1, 2),
);

// Resource nonce challenges.
rowC4b(
  "nonce-one-challenge-in-one-load",
  "new: one challenge in the one load with a session passes",
  "nonce",
  (ex, recorder) => sessionLoad(ex, recorder, { challenge: true }),
  pass,
  { "pds-nonce-challenges": 1, "loads-with-session": 1 },
);
rowC4b(
  "nonce-challenge-named-by-its-header",
  "new: the fork discards a challenge's body before its retry; the header names it",
  "nonce",
  (ex, recorder) => {
    sessionLoad(ex, recorder);
    openLoad(ex, "/moover");
    emitSession(ex, { challenge: true, unreadable: true });
    emitSession(ex);
  },
  pass,
  { "pds-nonce-challenges": 1, "loads-with-session": 2 },
);
for (const [label, wwwAuthenticate] of [
  ["another-dpop-error", 'DPoP error="invalid_token"'],
  ["another-scheme", 'Bearer error="use_dpop_nonce"'],
])
  rowC4b(
    `nonce-unread-401-with-${label}`,
    "new: an unread managed 401 whose header names no DPoP nonce challenge fails",
    "nonce",
    (ex, recorder) => {
      sessionLoad(ex, recorder);
      ex.emitResponse(ex.emitRequest(sessionUrl, "GET", "", proof), {
        status: 401,
        unreadable: true,
        headers: {
          "dpop-nonce": "synthetic-nonce",
          "www-authenticate": wwwAuthenticate,
        },
      });
    },
    fail("await-resource-nonce-read"),
  );
rowC4b(
  "nonce-two-challenges-in-one-load",
  "new: two challenges for one load with a session exceed the bound",
  "nonce",
  (ex, recorder) => {
    sessionLoad(ex, recorder, { challenge: true });
    emitSession(ex, { challenge: true });
  },
  fail("await-resource-nonce-count"),
  { "pds-nonce-challenges": 2, "loads-with-session": 1 },
);
rowC4b(
  "nonce-challenge-without-header",
  "new: a challenge without its DPoP-Nonce header fails",
  "nonce",
  (ex) => {
    openLoad(ex, "/moover");
    const request = ex.emitRequest(sessionUrl, "GET", "", proof);
    ex.emitResponse(request, {
      status: 401,
      body: '{"error":"use_dpop_nonce"}',
    });
    emitSession(ex);
  },
  fail("await-resource-nonce-header"),
  { "pds-nonce-challenges": 1, "loads-with-session": 1 },
);
rowC4b(
  "nonce-challenge-in-a-load-without-session",
  "new: a challenge with no load that read a session exceeds the bound",
  "nonce",
  (ex) => {
    openLoad(ex, "/moover");
    emitSession(ex, { challenge: true });
  },
  fail("await-resource-nonce-count"),
  { "pds-nonce-challenges": 1, "loads-with-session": 0 },
);
rowC4b(
  "nonce-issuer-challenge-is-not-a-resource-challenge",
  "new: the issuer's token challenge is not a resource nonce challenge",
  "nonce",
  (ex, recorder) => {
    sessionLoad(ex, recorder);
    issuerPost(ex, "/oauth/token", {
      requestBody: "grant_type=refresh_token",
      ...nonceChallenge,
    });
  },
  pass,
  { "pds-nonce-challenges": 0, "loads-with-session": 1 },
);

// Spaces counts, one row per rule of the admission and one per count rule.
const spacesCounts = (posts, reads, targets) => ({
  "spaces-managed-posts": posts,
  "spaces-managed-reads": reads,
  "spaces-target-posts": targets,
});
const spacesAdmission = (rule) => fail(`await-${rule}`);
rowC4b(
  "spaces-one-load-passes",
  "new: one load, one post, one read, one destination probe",
  "spaces",
  (ex, recorder) => sessionLoad(ex, recorder, { target: {} }),
  pass,
  spacesCounts(1, 1, 1),
);
rowC4b(
  "spaces-lone-read-challenge",
  "new: a nonce challenge with no answer after it is no answered read",
  "spaces",
  (ex, recorder) =>
    sessionLoad(ex, recorder, {
      target: {},
      read: {
        status: 401,
        body: sessionChallenge.body,
        responseHeaders: sessionChallenge.headers,
      },
    }),
  spacesAdmission("space-managed-read-answer"),
);
rowC4b(
  "spaces-read-after-nonce-challenge-is-one-read",
  "new: a nonce challenge before the answer is the same logical read",
  "spaces",
  (ex, recorder) => {
    sessionLoad(ex, recorder, { read: null });
    const listUrl = spaceUrl(runtime.managed, "listSpaces", "?limit=1");
    get(ex, listUrl, {
      headers: authorized,
      status: 401,
      body: sessionChallenge.body,
      responseHeaders: sessionChallenge.headers,
    });
    get(ex, listUrl, {
      headers: authorized,
      status: 200,
      body: noSpaces,
    });
    recorder.markDestinationChosen();
    post(ex, spaceUrl(runtime.target, "authorizeSpaceSync"), {
      requestBody: "{}",
      status: 400,
      body: rejection("InvalidRequest"),
    });
  },
  pass,
  spacesCounts(1, 1, 1),
);
const spaceRules = new Map();
const spaceRule = (rule, scenario, counts) =>
  spaceRules.set(rule, { scenario, counts });
spaceRule("space-before-first-load", (ex) =>
  exchange(ex, spaceUrl(runtime.managed, "authorizeSpaceSync"), "POST", {
    requestBody: "{}",
    headers: authorized,
    status: 400,
    body: rejection("InvalidRequest"),
  }),
);
spaceRule("space-other-origin", (ex, recorder) => {
  sessionLoad(ex, recorder, { target: {} });
  get(ex, spaceUrl("https://elsewhere.invalid", "listSpaces", "?limit=1"));
});
spaceRule("space-other-method", (ex, recorder) => {
  sessionLoad(ex, recorder, { target: {} });
  post(ex, spaceUrl(runtime.managed, "putSpaceRecord"), { requestBody: "{}" });
});
spaceRule("space-without-session", (ex) => {
  openLoad(ex, "/moover");
  exchange(ex, spaceUrl(runtime.managed, "authorizeSpaceSync"), "POST", {
    requestBody: "{}",
    headers: authorized,
    status: 400,
    body: rejection("InvalidRequest"),
  });
});
spaceRule("space-managed-post-body", (ex, recorder) =>
  sessionLoad(ex, recorder, { post: { requestBody: '{"space":"x"}' } }),
);
spaceRule("space-managed-post-answer", (ex, recorder) =>
  sessionLoad(ex, recorder, { post: { status: 200, body: "{}" } }),
);
spaceRule("space-managed-post-repeated", (ex, recorder) => {
  sessionLoad(ex, recorder, { target: {} });
  exchange(ex, spaceUrl(runtime.managed, "authorizeSpaceSync"), "POST", {
    requestBody: "{}",
    headers: authorized,
    status: 400,
    body: rejection("InvalidRequest"),
  });
});
spaceRule("space-managed-read-query", (ex, recorder) =>
  sessionLoad(ex, recorder, {
    read: { url: spaceUrl(runtime.managed, "listSpaces", "?limit=0") },
  }),
);
spaceRule("space-managed-read-before-post", (ex, recorder) =>
  sessionLoad(ex, recorder, { post: null }),
);
spaceRule("space-managed-read-answer", (ex, recorder) =>
  sessionLoad(ex, recorder, {
    read: { status: 403, body: rejection("ScopeMissingError") },
  }),
);
const listForMove = (ex, answer = {}) =>
  get(ex, spaceUrl(runtime.managed, "listSpaces", "?limit=100"), {
    headers: authorized,
    body: noSpaces,
    ...answer,
  });
spaceRule("space-managed-read-credentials", (ex, recorder) =>
  sessionLoad(ex, recorder, { read: { headers: {} } }),
);
spaceRule("space-managed-list-credentials", (ex, recorder) => {
  sessionLoad(ex, recorder, { target: {} });
  markTransfer(recorder);
  listForMove(ex, { headers: {} });
});
spaceRule("space-managed-list-outside-transfer", (ex, recorder) => {
  sessionLoad(ex, recorder, { target: {} });
  listForMove(ex);
  markTransfer(recorder);
});
spaceRule("space-managed-list-answer", (ex, recorder) => {
  sessionLoad(ex, recorder, { target: {} });
  markTransfer(recorder);
  listForMove(ex, { status: 403, body: rejection("ScopeMissingError") });
});
spaceRule("space-managed-list-repeated", (ex, recorder) => {
  sessionLoad(ex, recorder, { target: {} });
  markTransfer(recorder);
  listForMove(ex);
  listForMove(ex);
});
spaceRule("space-managed-read-repeated", (ex, recorder) => {
  sessionLoad(ex, recorder, { target: {} });
  exchange(ex, spaceUrl(runtime.managed, "listSpaces", "?limit=1"), "GET", {
    headers: authorized,
    status: 200,
    body: noSpaces,
  });
});
spaceRule("space-target-post-body", (ex, recorder) =>
  sessionLoad(ex, recorder, { target: { requestBody: '{"a":1}' } }),
);
spaceRule("space-target-post-credentials", (ex, recorder) =>
  sessionLoad(ex, recorder, { target: { headers: authorized } }),
);
spaceRule("space-target-post-before-destination", (ex) => {
  openLoad(ex, "/moover");
  emitSession(ex);
  exchange(ex, spaceUrl(runtime.managed, "authorizeSpaceSync"), "POST", {
    requestBody: "{}",
    headers: authorized,
    status: 400,
    body: rejection("InvalidRequest"),
  });
  exchange(ex, spaceUrl(runtime.managed, "listSpaces", "?limit=1"), "GET", {
    headers: authorized,
    status: 200,
    body: noSpaces,
  });
  exchange(ex, spaceUrl(runtime.target, "authorizeSpaceSync"), "POST", {
    requestBody: "{}",
    status: 400,
    body: rejection("InvalidRequest"),
  });
});
spaceRule("space-target-post-answer", (ex, recorder) =>
  sessionLoad(ex, recorder, { target: { status: 200, body: "{}" } }),
);
spaceRule("space-target-post-repeated", (ex, recorder) => {
  sessionLoad(ex, recorder, { target: {} });
  exchange(ex, spaceUrl(runtime.target, "authorizeSpaceSync"), "POST", {
    requestBody: "{}",
    status: 400,
    body: rejection("InvalidRequest"),
  });
});
const withSpacesSetup = (ex, recorder) => {
  spacesModesByRecorder.set(recorder, "with-spaces");
  sessionLoad(ex, recorder, {
    read: { body: '{"spaces":[{"space":"at:space/did:plc:x/t/k"}]}' },
    target: {},
  });
};
spaceRule("space-transfer-outside-window", (ex, recorder) => {
  withSpacesSetup(ex, recorder);
  get(
    ex,
    `${runtime.managed}/xrpc/com.atproto.space.exportSpaceMeta?space=at:space/did:plc:x/t/k`,
    { headers: authorized, status: 200 },
  );
});
spaceRule("space-transfer-credentials", (ex, recorder) => {
  withSpacesSetup(ex, recorder);
  markTransfer(recorder);
  post(ex, `${runtime.target}/xrpc/com.atproto.space.importSpaceMeta`, {
    headers: authorized,
    status: 200,
  });
});
spaceRule("space-transfer-answer", (ex, recorder) => {
  withSpacesSetup(ex, recorder);
  markTransfer(recorder);
  get(
    ex,
    `${runtime.managed}/xrpc/com.atproto.space.exportSpaceMeta?space=at:space/did:plc:x/t/k`,
    { headers: authorized, status: 500 },
  );
});
spaceRule("space-transfer-order", (ex, recorder) => {
  withSpacesSetup(ex, recorder);
  markTransfer(recorder);
  post(ex, `${runtime.target}/xrpc/com.atproto.space.importSpaceMeta`, {
    headers: { authorization: "Bearer dest" },
    status: 200,
  });
});
for (const [rule, { scenario }] of spaceRules)
  rowC4b(
    `spaces-${rule}`,
    `new: the admission rule ${rule} fails the leg at that rule`,
    "spaces",
    scenario,
    spacesAdmission(rule),
  );
rowC4b(
  "spaces-one-list-inside-the-move",
  "new: the move lists the account's Spaces once, after at most one nonce challenge",
  "spaces",
  (ex, recorder) => {
    sessionLoad(ex, recorder, { target: {} });
    markTransfer(recorder);
    listForMove(ex, {
      status: 401,
      unreadable: true,
      responseHeaders: sessionChallenge.headers,
    });
    listForMove(ex);
  },
  pass,
  spacesCounts(1, 1, 1),
);
rowC4b(
  "spaces-load-without-post",
  "new: a load with a session that sent no managed post fails the per-load count",
  "spaces",
  (ex, recorder) =>
    sessionLoad(ex, recorder, { post: null, read: null, target: {} }),
  fail("await-spaces-managed-per-load"),
  spacesCounts(0, 0, 1),
);
rowC4b(
  "spaces-second-load-without-read",
  "new: a second load with a post but no read fails the per-load count",
  "spaces",
  (ex, recorder) => {
    sessionLoad(ex, recorder, { target: {} });
    sessionLoad(ex, recorder, { read: null });
  },
  fail("await-spaces-managed-per-load"),
  spacesCounts(2, 1, 1),
);
rowC4b(
  "spaces-no-destination-probe",
  "new: a run whose wizard never probed the destination fails",
  "spaces",
  (ex, recorder) => sessionLoad(ex, recorder),
  fail("await-spaces-target-post"),
  spacesCounts(1, 1, 0),
);
rowC4b(
  "spaces-no-load-with-a-session",
  "new: no load with a session fails",
  "spaces",
  (ex) => openLoad(ex, "/moover"),
  fail("await-spaces-managed-per-load"),
  spacesCounts(0, 0, 0),
);

// Control legs.
const controlRun = (extra) => (ex, recorder) => {
  openLoad(ex, "/");
  get(ex, `${runtime.managed}/xrpc/com.atproto.server.describeServer`);
  extra?.(ex, recorder);
};
rowC4b(
  "control-resolver-clean",
  "new: no PAR, no code grant and no production resolver attempt",
  "resolver",
  controlRun(),
  pass,
  { "par-requests": 0, "code-grants": 0, "production-resolver-attempts": 0 },
);
rowC4b(
  "control-resolver-production-attempt-without-response",
  "new: a response-less request to a production resolver still fails",
  "resolver",
  controlRun((ex) =>
    get(ex, "https://resolver.production.invalid/xrpc/x", { respond: false }),
  ),
  fail("await-control-resolver-production"),
  { "par-requests": 0, "code-grants": 0, "production-resolver-attempts": 1 },
);
rowC4b(
  "control-resolver-par",
  "new: a PAR in the control run fails",
  "resolver",
  controlRun((ex) => emitPar(ex, { respond: false })),
  fail("await-control-resolver-par"),
  { "par-requests": 1, "code-grants": 0, "production-resolver-attempts": 0 },
);
rowC4b(
  "control-resolver-code-request",
  "new: an authorization_code token request in the control run fails, answered or not",
  "resolver",
  controlRun((ex) => emitCodeExchange(ex, { respond: false })),
  fail("await-control-resolver-code"),
  { "par-requests": 0, "code-grants": 1, "production-resolver-attempts": 0 },
);
rowC4b(
  "control-directory-clean",
  "new: no production directory attempt and no sandbox PLC read from the fork",
  "directory",
  controlRun(),
  pass,
  { "production-directory-attempts": 0, "sandbox-plc-reads-from-fork": 0 },
);
rowC4b(
  "control-directory-production-attempt-without-response",
  "new: a response-less request to a production directory still fails",
  "directory",
  controlRun((ex) =>
    get(ex, "https://plc.production.invalid/did:plc:x", { respond: false }),
  ),
  fail("await-control-directory-production"),
  { "production-directory-attempts": 1, "sandbox-plc-reads-from-fork": 0 },
);
rowC4b(
  "control-directory-sandbox-plc-read",
  "new: a read of the sandbox PLC directory from the fork fails",
  "directory",
  controlRun((ex) => get(ex, documentUrl)),
  fail("await-control-directory-plc"),
  { "production-directory-attempts": 0, "sandbox-plc-reads-from-fork": 1 },
);

// m9: the natural refresh follows the reload after the idle.
rowC4b(
  "refresh-before-the-idle-reload",
  "new: the only refresh grant came before the recorder position of the idle reload",
  "refresh",
  (ex, recorder) => {
    cleanRun(ex);
    resumeRefresh(ex);
    markResume(recorder);
    ex.navigate();
    openLoad(ex, "/moover");
  },
  fail("await-refresh-after-idle"),
  refreshCounts(1, 0),
);
// m8: a managed 401 whose only nonce signal is the WWW-Authenticate header.
rowC4b(
  "nonce-header-only-challenge-counts",
  "new: a managed 401 challenged by header alone, with no nonce, is counted and fails",
  "nonce",
  (ex) => {
    openLoad(ex, "/moover");
    emitSession(ex);
    const request = ex.emitRequest(sessionUrl, "GET", "", proof);
    ex.emitResponse(request, {
      status: 401,
      body: "{}",
      headers: {
        "www-authenticate": sessionChallenge.headers["www-authenticate"],
      },
    });
  },
  fail("await-resource-nonce-header"),
  { "pds-nonce-challenges": 1, "loads-with-session": 1 },
);
// F2: the boundary is the reload's own navigation, not the recorded position.
rowC4b(
  "refresh-between-the-position-and-the-reload",
  "new: a refresh grant after the recorded position and before the reload's navigation fails",
  "refresh",
  (ex, recorder) => {
    cleanRun(ex);
    markResume(recorder);
    resumeRefresh(ex);
    ex.navigate();
    openLoad(ex, "/moover");
  },
  fail("await-refresh-after-idle"),
  refreshCounts(1, 0),
);
rowC4b(
  "refresh-without-a-reload-navigation",
  "new: a refresh grant after the recorded position with no fork navigation after it fails",
  "refresh",
  (ex, recorder) => {
    cleanRun(ex);
    markResume(recorder);
    resumeRefresh(ex);
  },
  fail("await-refresh-after-idle"),
  refreshCounts(1, 0),
);
// F3: a token endpoint challenge counts by either signal, once per response.
const headerChallenge = {
  status: 400,
  body: "{}",
  responseHeaders: {
    "dpop-nonce": "synthetic-nonce",
    "www-authenticate": sessionChallenge.headers["www-authenticate"],
  },
};
rowC4b(
  "refresh-header-only-token-challenges-count",
  "new: header-only token endpoint challenges, before the code grant and before the refresh grant, are counted",
  "refresh",
  refreshRun((ex) => {
    issuerPost(ex, "/oauth/token", {
      requestBody: "grant_type=authorization_code&code=y",
      ...headerChallenge,
    });
    issuerPost(ex, "/oauth/token", {
      requestBody: "grant_type=refresh_token&refresh_token=z",
      ...headerChallenge,
    });
    emitCodeExchange(ex, { grant: "refresh_token" });
  }),
  pass,
  refreshCounts(1, 2),
);
rowC4b(
  "refresh-both-signals-count-once",
  "new: a token endpoint challenge with both the JSON error and the header counts once",
  "refresh",
  refreshRun((ex) => {
    issuerPost(ex, "/oauth/token", {
      requestBody: "grant_type=refresh_token&refresh_token=z",
      ...nonceChallenge,
      responseHeaders: {
        ...nonceChallenge.responseHeaders,
        "www-authenticate": sessionChallenge.headers["www-authenticate"],
      },
    });
    emitCodeExchange(ex, { grant: "refresh_token" });
  }),
  pass,
  refreshCounts(1, 1),
);
// F4: the retry follows the answered challenge.
rowC4b(
  "refresh-overlapping-requests",
  "new: two refresh requests sent before the first is answered, a challenge then a grant, fail",
  "refresh",
  refreshRun((ex) => {
    const challenged = issuerPost(ex, "/oauth/token", {
      requestBody: "grant_type=refresh_token&refresh_token=z",
      respond: false,
    });
    const granted = emitCodeExchange(ex, {
      grant: "refresh_token",
      respond: false,
    });
    ex.emitResponse(challenged, {
      status: nonceChallenge.status,
      body: nonceChallenge.body,
      headers: nonceChallenge.responseHeaders,
    });
    ex.emitResponse(granted, { status: 200, body: fixtureToken });
  }),
  fail("await-refresh-challenge-shape"),
  refreshCounts(1, 1),
);
// F5: a rejection whose body read never finished is refused where it is judged.
rowC4b(
  "nonce-unread-managed-401",
  "new: a managed 401 on describeServer whose body never arrives fails the resource leg",
  "nonce",
  (ex, recorder) => {
    sessionLoad(ex, recorder);
    get(ex, `${runtime.managed}/xrpc/com.atproto.server.describeServer`, {
      status: 401,
      body: "{}",
      pending: true,
    });
  },
  fail("await-resource-nonce-read"),
  { "pds-nonce-challenges": 0, "loads-with-session": 1 },
  { recorder: { rejectionReadBudgetMs: 20 } },
);
rowC4b(
  "refresh-unread-code-exchange-rejection",
  "new: a code exchange rejection whose body never arrives fails the refresh leg",
  "refresh",
  refreshRun((ex) => {
    issuerPost(ex, "/oauth/token", {
      requestBody: "grant_type=authorization_code&code=y",
      ...nonceChallenge,
      pending: true,
    });
    resumeRefresh(ex);
  }),
  fail("await-token-challenge-read"),
  refreshCounts(1, 0),
  { recorder: { rejectionReadBudgetMs: 20 } },
);
// M5: only a GET holds the session.
rowC4b(
  "nonce-options-session-read-is-no-session",
  "new: an OPTIONS 200 with an identity body does not make a load a load with a session",
  "nonce",
  (ex) => {
    openLoad(ex, "/moover");
    ex.emitResponse(ex.emitRequest(sessionUrl, "OPTIONS", "", proof), {
      status: 200,
      body: JSON.stringify(identity),
    });
    emitSession(ex, { challenge: true });
  },
  fail("await-resource-nonce-count"),
  { "pds-nonce-challenges": 1, "loads-with-session": 0 },
);
// m5: no issuer round trip in the control.
rowC4b(
  "control-resolver-issuer-navigation",
  "new: a main-frame navigation to the issuer with no PAR fails",
  "resolver",
  controlRun((ex) =>
    ex.emitRequest(
      `${runtime.issuer}/oauth/authorize`,
      "GET",
      "",
      {},
      {
        navigation: true,
      },
    ),
  ),
  fail("await-control-resolver-navigation"),
  { "par-requests": 0, "code-grants": 0, "production-resolver-attempts": 0 },
);

for (const row of rowsC4b)
  test(`row ${row.id}`, async () => {
    const { records, recorder } = await observe(row.scenario, row.recorder);
    const result = legsC4b[row.leg](records, recorder);
    assert.equal(result.ok, row.expect.ok, JSON.stringify(result));
    if (!row.expect.ok) {
      assert.equal(result.step, row.expect.step);
      assert.ok(isStepToken(result.step));
    }
    for (const [name, n] of Object.entries(row.counts ?? {}))
      assert.equal(result.counts[name], n, `count ${name}`);
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.counts));
  });

test("C4b row ids are unique and none repeats a carried row id", () => {
  const ids = rowsC4b.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
  const carried = new Set(rows.map(({ id }) => id));
  assert.ok(ids.every((id) => !carried.has(id)));
});

test("the C4b rows cover every step token a new leg can fail at", () => {
  const steps = new Set(
    rowsC4b.filter((row) => !row.expect.ok).map((row) => row.expect.step),
  );
  const expected = [
    "await-refresh-after-idle",
    "await-refresh-challenge-shape",
    "await-refresh-dpop-header",
    "await-refresh-leg",
    "await-refresh-no-code-grant",
    "await-refresh-spaces-scope",
    "await-refresh-subject",
    "await-resource-nonce-count",
    "await-resource-nonce-header",
    "await-resource-nonce-read",
    "await-token-challenge-read",
    "await-spaces-managed-per-load",
    "await-spaces-target-post",
    ...spacesAdmissionRules.map((rule) => `await-${rule}`),
    "await-control-directory-plc",
    "await-control-directory-production",
    "await-control-resolver-code",
    "await-control-resolver-navigation",
    "await-control-resolver-par",
    "await-control-resolver-production",
  ].sort();
  assert.deepEqual([...steps].sort(), expected);
});

test("every admission rule has a row that fails the Spaces leg at it", () => {
  assert.deepEqual(
    [...spaceRules.keys()].sort(),
    [...spacesAdmissionRules].sort(),
  );
});

// Head unchanged.
const headCases = [
  ["head-unchanged", {}, pass],
  [
    "head-managed-account-not-active",
    { managedStatus: "deactivated" },
    fail("await-managed-repo-status"),
  ],
  [
    "head-managed-status-differs-from-baseline",
    { baseline: { managedStatus: "not-active" } },
    fail("await-managed-repo-status"),
  ],
  [
    "head-both-sides-deactivated-is-not-active",
    {
      managedStatus: "deactivated",
      baseline: { managedStatus: "deactivated" },
    },
    fail("await-managed-repo-status"),
  ],
  [
    "head-both-sides-target-has-a-repo",
    { targetStatus: "active", baseline: { targetStatus: "active" } },
    fail("await-move-target-repo-status"),
  ],
  [
    "head-move-target-has-a-repo",
    { targetStatus: "active" },
    fail("await-move-target-repo-status"),
  ],
  [
    "head-target-status-differs-from-baseline",
    { baseline: { targetStatus: "deactivated" } },
    fail("await-move-target-repo-status"),
  ],
  [
    "head-moved-cid",
    { head: { cid: "bafyreimoved", operation: baselineHead.head.operation } },
    fail("await-canonical-head-read"),
  ],
  [
    "head-same-cid-other-operation",
    { head: { cid: baselineHead.head.cid, operation: { type: "other" } } },
    fail("await-canonical-head-read"),
  ],
  [
    "head-missing-on-both-sides",
    { head: undefined, baseline: { head: undefined } },
    fail("await-canonical-head-read"),
  ],
];
for (const [id, change, expect] of headCases)
  test(`row ${id}`, () => {
    const { baseline: baselineChange, ...observedChange } = change;
    const result = headUnchangedLeg(
      { ...baselineHead, ...baselineChange },
      { ...baselineHead, ...observedChange },
    );
    assert.equal(result.ok, expect.ok, JSON.stringify(result));
    if (!expect.ok) assert.equal(result.step, expect.step);
    assert.deepEqual(result.counts, {});
    assert.ok(Object.isFrozen(result));
  });

test("a control leg refuses malformed production origins as a harness defect", () => {
  for (const bad of [
    { ...production, resolverOrigins: [] },
    { ...production, directoryOrigins: ["https://plc.production.invalid/x"] },
    { ...production, resolverOrigins: [runtime.plc] },
  ]) {
    assert.throws(() => controlResolverLeg([], bad, runtime));
    assert.throws(() => controlDirectoryLeg([], bad, runtime));
  }
});

// The parity vector: the clean main run reproduces plan 012 section 1.1.
const legCounts = (results) =>
  Object.assign({}, ...results.map(({ counts }) => counts));

async function mainVector(options) {
  const { records, recorder } = await observe((ex, rec) =>
    mainRun(ex, rec, options),
  );
  const results = [
    terminalOauthLeg(records, runtime),
    sessionsLeg(records, identity),
    zeroMoveLeg(records, { spacesJudgedByRun: true }),
    refreshOf(records, recorder),
    resourceNonceLeg(records),
    spacesLeg(records, recorder.destinationMarks()),
  ];
  return { results, counts: legCounts(results) };
}

test("the clean main run reproduces the section 1.1 vector exactly", async () => {
  const { results, counts } = await mainVector();
  assert.deepEqual(
    results.map(({ ok }) => ok),
    results.map(() => true),
  );
  assert.deepEqual(counts, {
    "par-requests": 2,
    "par-responded": 2,
    "par-201": 1,
    "par-400": 1,
    "code-grants": 1,
    "plc-reads": 2,
    "foreign-attempts": 2,
    "foreign-responded": 0,
    "move-writes": 0,
    "unexpected-writes": 0,
    "plc-other": 0,
    "xrpc-unlisted": 0,
    "refresh-grants": 1,
    "token-nonce-challenges": 1,
    "pds-nonce-challenges": 2,
    "loads-with-session": 3,
    "spaces-managed-posts": 3,
    "spaces-managed-reads": 3,
    "spaces-target-posts": 1,
  });
});

// Every count the main pattern lists, built from the legs and the ledger as
// the spec will, then judged by the pattern evaluator.
function verdictFor(counts, { variant = "main", stages } = {}) {
  const ledger = createPreflightLedger({ variant });
  for (const stage of stages ?? preflightPatterns[variant].stages)
    ledger.mark(stage, "passed");
  for (const name of preflightCountNames)
    if (Object.hasOwn(counts, name)) ledger.count(name, counts[name]);
  const receipts = ledger.receiptLines().map(parsePreflightReceiptLine);
  assert.ok(receipts.every(Boolean));
  return evaluatePreflightReceipts(receipts, { variant, runnerExit: 0 });
}

test("the legs' counts earn a0-main-pass and each single deviation is refused", async () => {
  const { counts } = await mainVector();
  const names = [
    ...preflightPatterns.main.counts.map(({ name }) => name),
    ...preflightPatterns.main.informational,
  ];
  assert.deepEqual(
    names.filter((name) => !Object.hasOwn(counts, name)),
    [],
    "every count of the main pattern is emitted by a leg",
  );
  assert.equal(verdictFor(counts).verdict, "a0-main-pass");
  for (const [name, change] of Object.entries({
    "par-requests": 3,
    "par-responded": 1,
    "par-201": 2,
    "par-400": 0,
    "code-grants": 2,
    "refresh-grants": 0,
    "token-nonce-challenges": 2,
    "pds-nonce-challenges": 4,
    "loads-with-session": 2,
    "plc-reads": 1,
    "spaces-managed-posts": 2,
    "spaces-managed-reads": 4,
    "spaces-target-posts": 2,
    "foreign-responded": 1,
    "move-writes": 1,
    "unexpected-writes": 1,
    "plc-other": 1,
    "xrpc-unlisted": 1,
  })) {
    const verdict = verdictFor({ ...counts, [name]: change });
    assert.equal(verdict.verdict, null, name);
    assert.match(verdict.reason, /^count-mismatch:/, name);
  }
});

test("a refresh answered on the first reload still leaves the main vector intact", async () => {
  // The refresh with no preceding challenge is a legal variation of the run.
  const { results, counts } = await mainVector({
    refresh: { challenge: false },
  });
  assert.ok(results.every(({ ok }) => ok));
  assert.equal(counts["token-nonce-challenges"], 0);
  assert.equal(verdictFor(counts).verdict, "a0-main-pass");
});

test("the main run's legs are independent of one another", async () => {
  // A defect in one leg leaves the others' verdicts and counts alone.
  const { records, recorder } = await observe((ex, rec) =>
    mainRun(ex, rec, {
      last: {
        emit: (e) =>
          post(e, `${runtime.target}/xrpc/com.atproto.repo.createRecord`),
      },
    }),
  );
  assert.equal(zeroMoveLeg(records).ok, false);
  assert.equal(refreshOf(records, recorder).ok, true);
  assert.equal(spacesLeg(records, recorder.destinationMarks()).ok, true);
  assert.equal(resourceNonceLeg(records).ok, true);
});

test("a control run's counts earn a0-control-pass", async () => {
  const { records } = await observe(controlRun());
  const counts = legCounts([
    controlResolverLeg(records, production, runtime),
    controlDirectoryLeg(records, production, runtime),
    zeroMoveLeg(records),
  ]);
  // The control pattern lists no plc-reads count (it forbids the fork any PLC
  // read instead), so the spec reports only the names the pattern lists.
  const listed = new Set([
    ...preflightPatterns.control.counts.map(({ name }) => name),
    ...preflightPatterns.control.informational,
  ]);
  assert.ok(Object.hasOwn(counts, "plc-reads"));
  for (const name of Object.keys(counts))
    if (!listed.has(name)) delete counts[name];
  assert.deepEqual(
    [...listed].filter((name) => !Object.hasOwn(counts, name)),
    [],
    "every count of the control pattern is emitted by a leg",
  );
  const verdict = verdictFor(counts, { variant: "control" });
  assert.equal(verdict.verdict, "a0-control-pass", verdict.reason);
  assert.equal(
    verdictFor({ ...counts, "par-requests": 1 }, { variant: "control" })
      .verdict,
    null,
  );
});

// ---- Control: positive evidence of the fork's attempt at the wrong origin ----

const wrongOrigin = "https://mailpit.atmosbox.internal";
const wrongRecord = (method, pathname, answered = true) => ({
  origin: wrongOrigin,
  method,
  pathname,
  role: "foreign",
  kind: "foreign-unlisted",
  facts: answered ? { status: 404 } : null,
});
const resolveHandlePath = "/xrpc/com.atproto.identity.resolveHandle";

test("control attempt leg: a read of the expected path at the wrong origin holds, answered or not", () => {
  for (const answered of [true, false]) {
    const leg = controlAttemptLeg(
      [wrongRecord("GET", resolveHandlePath, answered)],
      wrongOrigin,
      resolveHandlePath,
    );
    assert.equal(leg.ok, true);
    assert.deepEqual(leg.counts, {});
  }
});

test("control attempt leg: no attempt at the wrong origin fails with its step", () => {
  for (const records of [
    [],
    [wrongRecord("GET", "/other")],
    [{ ...wrongRecord("GET", resolveHandlePath), origin: "https://x.test" }],
  ]) {
    const leg = controlAttemptLeg(records, wrongOrigin, resolveHandlePath);
    assert.equal(leg.ok, false);
    assert.equal(leg.step, "await-control-attempt-at-wrong-origin");
  }
});

test("control attempt leg: a write to the wrong origin fails even beside the expected read", () => {
  const leg = controlAttemptLeg(
    [
      wrongRecord("GET", resolveHandlePath),
      wrongRecord("POST", "/oauth/par", false),
    ],
    wrongOrigin,
    resolveHandlePath,
  );
  assert.equal(leg.ok, false);
  assert.equal(leg.step, "await-control-wrong-origin-reads-only");
});

test("control attempt leg: an unexpected read at the wrong origin fails beside the expected ones", () => {
  const records = [
    wrongRecord("GET", resolveHandlePath),
    wrongRecord("GET", "/api/v1/messages"),
  ];
  const leg = controlAttemptLeg(records, wrongOrigin, resolveHandlePath);
  assert.equal(leg.ok, false);
  assert.equal(leg.step, "await-control-wrong-origin-expected-only");
  const didPath = "/did%3Aplc%3Aabc";
  const later = controlAttemptLeg(
    [wrongRecord("GET", resolveHandlePath), wrongRecord("GET", didPath)],
    wrongOrigin,
    didPath,
    [resolveHandlePath],
  );
  assert.equal(later.ok, true);
  assert.equal(
    controlAttemptLeg(
      [wrongRecord("GET", resolveHandlePath), wrongRecord("GET", didPath)],
      wrongOrigin,
      didPath,
    ).ok,
    false,
  );
});

test("control attempt leg: the handle attempt must carry the fixture handle when the caller binds it", () => {
  const bound = { fixtureHandlePathname: resolveHandlePath };
  const records = (handleMatches) => [
    { ...wrongRecord("GET", resolveHandlePath), handleMatches },
  ];
  assert.equal(
    controlAttemptLeg(records(true), wrongOrigin, resolveHandlePath, [], bound)
      .ok,
    true,
  );
  const other = controlAttemptLeg(
    records(false),
    wrongOrigin,
    resolveHandlePath,
    [],
    bound,
  );
  assert.equal(other.ok, false);
  assert.equal(other.step, "await-control-attempt-fixture-handle");
  // The later stages bind the earlier handle attempt, not their own path.
  const didPath = "/did%3Aplc%3Aabc";
  const later = (handleMatches) =>
    controlAttemptLeg(
      [...records(handleMatches), wrongRecord("GET", didPath)],
      wrongOrigin,
      didPath,
      [resolveHandlePath],
      bound,
    );
  assert.equal(later(true).ok, true);
  assert.equal(later(false).step, "await-control-attempt-fixture-handle");
  // Unbound callers keep the earlier behaviour.
  assert.equal(
    controlAttemptLeg(records(false), wrongOrigin, resolveHandlePath).ok,
    true,
  );
});

test("control attempt leg: a POST is not the attempt even at the expected path", () => {
  const leg = controlAttemptLeg(
    [wrongRecord("POST", resolveHandlePath)],
    wrongOrigin,
    resolveHandlePath,
  );
  assert.equal(leg.ok, false);
  assert.equal(leg.step, "await-control-attempt-at-wrong-origin");
});

test("control attempt leg: a non-origin or a relative path is a harness defect", () => {
  assert.throws(() =>
    controlAttemptLeg([], `${wrongOrigin}/path`, resolveHandlePath),
  );
  assert.throws(() => controlAttemptLeg([], wrongOrigin, "xrpc/x"));
});

test("the wrong origin's answered read is a zero-move foreign response unless the caller keeps it out", () => {
  const records = [wrongRecord("GET", resolveHandlePath)];
  const unfiltered = zeroMoveLeg(records);
  assert.equal(unfiltered.ok, false);
  assert.equal(unfiltered.counts["foreign-responded"], 1);
  const filtered = zeroMoveLeg(
    records.filter(({ origin }) => origin !== wrongOrigin),
  );
  assert.equal(filtered.ok, true);
});

// ---- D-CR-2 outward departure Spaces admission ----

// The fork signs in to the new account with its password: a bearer token and
// no DPoP proof.
const destinationSession = { authorization: "Bearer new-account" };

async function recordDepartureTransfer({
  preTransferProbes = 1,
  inTransferProbes = [{}],
  postTransferProbes = [],
  listSpacesBody = noSpaces,
  inTransferEmit,
  extraEmit,
} = {}) {
  const ex = fakeExchanges();
  const recorder = createTrafficRecorder(runtime);
  ex.connect(recorder);
  openLoad(ex, "/oauth/callback?code=z", 302);
  emitSession(ex);
  post(ex, `${runtime.managed}${spacePost}`, {
    requestBody: "{}",
    headers: proof,
    status: 400,
    body: '{"error":"InvalidRequest"}',
  });
  get(ex, `${runtime.managed}/xrpc/com.atproto.space.listSpaces?limit=1`, {
    headers: authorized,
    status: 200,
    body: listSpacesBody,
  });
  recorder.markDestinationChosen();
  const emitTargetProbe = ({
    headers = {},
    status = 400,
    body = '{"error":"InvalidRequest"}',
    requestBody = "{}",
    respond = true,
  } = {}) =>
    post(ex, `${runtime.target}${spacePost}`, {
      requestBody,
      headers,
      status,
      body,
      respond,
    });
  for (let i = 0; i < preTransferProbes; i += 1) emitTargetProbe();
  const transferStartSeq = recorder.position();
  for (const probe of inTransferProbes)
    emitTargetProbe({ headers: destinationSession, ...probe });
  post(ex, `${runtime.target}/xrpc/com.atproto.server.createAccount`, {
    status: 200,
  });
  post(ex, `${runtime.target}/xrpc/com.atproto.repo.importRepo`, {
    status: 200,
  });
  post(ex, `${runtime.target}/xrpc/com.atproto.repo.uploadBlob`, {
    status: 200,
  });
  post(
    ex,
    `${runtime.managed}/xrpc/com.atproto.identity.requestPlcOperationSignature`,
    { status: 200 },
  );
  inTransferEmit?.(ex);
  const transferEndSeq = recorder.position();
  for (const probe of postTransferProbes) emitTargetProbe(probe);
  extraEmit?.(ex);
  const records = await recorder.snapshot();
  const operationAttempts = records
    .filter(
      (record) =>
        record.method === "POST" && record.pathname.startsWith("/xrpc/"),
    )
    .map((record) => ({
      seq: record.seq,
      origin: record.origin,
      pathname: record.pathname,
      method: record.method,
      result: record.facts?.rejection ?? { status: record.facts?.status },
    }));
  return {
    records,
    destinationMarks: recorder.destinationMarks(),
    transferStartSeq,
    transferEndSeq,
    operationAttempts,
  };
}

test("D-CR-2 spacesLeg admits one refused destination probe inside transfer and refuses a second or non-400 probe", async () => {
  const single = await recordDepartureTransfer({ inTransferProbes: [{}] });
  const pass = spacesLeg(single.records, single.destinationMarks, {
    transferStartSeq: single.transferStartSeq,
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.counts["spaces-target-posts"], 2);

  // Default A0' spacesLeg stays strict: no signed-in destination probe.
  const strictA0 = spacesLeg(single.records, single.destinationMarks);
  assert.equal(strictA0.ok, false);
  assert.equal(strictA0.step, "await-space-target-post-credentials");

  // Zero in-transfer destination probes also passes D-CR-2.
  const noneInTransfer = await recordDepartureTransfer({
    inTransferProbes: [],
  });
  assert.equal(
    spacesLeg(noneInTransfer.records, noneInTransfer.destinationMarks, {
      transferStartSeq: noneInTransfer.transferStartSeq,
    }).ok,
    true,
  );

  // Two in-transfer destination probes fail closed.
  const repeated = await recordDepartureTransfer({
    inTransferProbes: [{}, {}],
  });
  const repeatedLeg = spacesLeg(repeated.records, repeated.destinationMarks, {
    transferStartSeq: repeated.transferStartSeq,
  });
  assert.equal(repeatedLeg.ok, false);
  assert.equal(repeatedLeg.step, "await-space-target-post-repeated");

  // Non-400 (200) in-transfer probe fails closed, and so does one that uses
  // the source session or none at all.
  const ok200 = await recordDepartureTransfer({
    inTransferProbes: [{ status: 200, body: "{}" }],
  });
  const ok200Leg = spacesLeg(ok200.records, ok200.destinationMarks, {
    transferStartSeq: ok200.transferStartSeq,
  });
  assert.equal(ok200Leg.ok, false);
  assert.equal(ok200Leg.step, "await-space-target-post-answer");

  for (const headers of [authorized, {}]) {
    const wrongSession = await recordDepartureTransfer({
      inTransferProbes: [{ headers }],
    });
    const leg = spacesLeg(wrongSession.records, wrongSession.destinationMarks, {
      transferStartSeq: wrongSession.transferStartSeq,
    });
    assert.equal(leg.ok, false);
    assert.equal(leg.step, "await-space-target-post-credentials");
  }

  // Missing pre-transfer destination probe fails await-spaces-target-post.
  const missingPre = await recordDepartureTransfer({
    preTransferProbes: 0,
    inTransferProbes: [{}],
  });
  const missingPreLeg = spacesLeg(
    missingPre.records,
    missingPre.destinationMarks,
    { transferStartSeq: missingPre.transferStartSeq },
  );
  assert.equal(missingPreLeg.ok, false);
  assert.equal(missingPreLeg.step, "await-spaces-target-post");
});

test("D-CR-2 admitDepartureSpacesOperations strips only admitted Spaces probes and fails closed on violations", async () => {
  const valid = await recordDepartureTransfer({ inTransferProbes: [{}] });
  const remaining = admitDepartureSpacesOperations(
    valid.operationAttempts,
    valid.records,
    valid.destinationMarks,
    { transferStartSeq: valid.transferStartSeq },
  );
  assert.deepEqual(
    remaining.map(({ origin, pathname }) => [origin, pathname]),
    [
      [runtime.target, "/xrpc/com.atproto.server.createAccount"],
      [runtime.target, "/xrpc/com.atproto.repo.importRepo"],
      [runtime.target, "/xrpc/com.atproto.repo.uploadBlob"],
      [
        runtime.managed,
        "/xrpc/com.atproto.identity.requestPlcOperationSignature",
      ],
    ],
  );

  // Ordinal-based matching (used by browserTraffic in outgoing-moover-journey.spec.mjs).
  const byOrdinal = [];
  const counts = new Map();
  for (const attempt of valid.operationAttempts) {
    const key = `${attempt.method} ${attempt.origin}${attempt.pathname}`;
    const ordinal = counts.get(key) ?? 0;
    counts.set(key, ordinal + 1);
    const { seq: _seq, ...withoutSeq } = attempt;
    byOrdinal.push({ ...withoutSeq, ordinal });
  }
  const remainingByOrdinal = admitDepartureSpacesOperations(
    byOrdinal,
    valid.records,
    valid.destinationMarks,
    { transferStartSeq: valid.transferStartSeq },
  );
  assert.equal(remainingByOrdinal.length, 4);

  // Refused: second in-transfer destination probe.
  const repeated = await recordDepartureTransfer({
    inTransferProbes: [{}, {}],
  });
  assert.throws(
    () =>
      admitDepartureSpacesOperations(
        repeated.operationAttempts,
        repeated.records,
        repeated.destinationMarks,
        { transferStartSeq: repeated.transferStartSeq },
      ),
    /space-target-post-repeated/,
  );

  // Refused: 200 response on destination probe.
  const status200 = await recordDepartureTransfer({
    inTransferProbes: [{ status: 200, body: "{}" }],
  });
  assert.throws(
    () =>
      admitDepartureSpacesOperations(
        status200.operationAttempts,
        status200.records,
        status200.destinationMarks,
        { transferStartSeq: status200.transferStartSeq },
      ),
    /space-target-post-answer/,
  );

  // Refused: unexpected Space write inside transfer.
  const extraSpace = await recordDepartureTransfer({
    inTransferProbes: [{}],
    extraEmit: (ex) =>
      post(ex, `${runtime.target}/xrpc/com.atproto.space.importSpaceMeta`, {
        status: 400,
      }),
  });
  assert.throws(
    () =>
      admitDepartureSpacesOperations(
        extraSpace.operationAttempts,
        extraSpace.records,
        extraSpace.destinationMarks,
        { transferStartSeq: extraSpace.transferStartSeq },
      ),
    /space-other-method/,
  );

  // Refused: destination probe sent after transferEndSeq even with 0 probes
  // inside transfer.
  const postTransfer = await recordDepartureTransfer({
    inTransferProbes: [],
    postTransferProbes: [{}],
  });
  const postTransferLeg = spacesLeg(
    postTransfer.records,
    postTransfer.destinationMarks,
    {
      transferStartSeq: postTransfer.transferStartSeq,
      transferEndSeq: postTransfer.transferEndSeq,
    },
  );
  assert.equal(postTransferLeg.ok, false);
  assert.equal(postTransferLeg.step, "await-space-target-post-repeated");
  assert.throws(
    () =>
      admitDepartureSpacesOperations(
        postTransfer.operationAttempts,
        postTransfer.records,
        postTransfer.destinationMarks,
        {
          transferStartSeq: postTransfer.transferStartSeq,
          transferEndSeq: postTransfer.transferEndSeq,
        },
      ),
    /space-target-post-repeated/,
  );

  // Refused: control-style zeroMoveLeg (spacesJudgedByRun: false) stays fail-closed
  // on the pre-transfer Spaces probes while spacesJudgedByRun: true admits them.
  const preTransferRecords = valid.records.filter(
    (record) => record.seq < valid.transferStartSeq,
  );
  assert.equal(zeroMoveLeg(preTransferRecords).ok, false);
  assert.equal(zeroMoveLeg(preTransferRecords).step, "await-zero-move-spaces");
  assert.equal(
    zeroMoveLeg(preTransferRecords, { spacesJudgedByRun: true }).ok,
    true,
  );
});

test("spacesLeg and admitDepartureSpacesOperations honor spacesMode while keeping no-spaces default fail-closed", async () => {
  const spaceRef = "at:space/did:plc:abcdefghijklmnopqrstuvwx/com.example/s1";
  const oneSpace = JSON.stringify({ spaces: [{ space: spaceRef }] });
  const encoded = encodeURIComponent(spaceRef);
  const run = await recordDepartureTransfer({
    listSpacesBody: oneSpace,
    inTransferProbes: [{ headers: {} }, { headers: destinationSession }],
    inTransferEmit: (ex) => {
      get(
        ex,
        `${runtime.managed}/xrpc/com.atproto.space.listSpaces?limit=100`,
        {
          headers: authorized,
          status: 200,
          body: oneSpace,
        },
      );
      get(
        ex,
        `${runtime.managed}/xrpc/com.atproto.space.exportSpaceMeta?space=${encoded}`,
        {
          headers: authorized,
          status: 200,
        },
      );
      post(ex, `${runtime.target}/xrpc/com.atproto.space.importSpaceMeta`, {
        headers: destinationSession,
        status: 200,
      });
      get(
        ex,
        `${runtime.managed}/xrpc/com.atproto.space.getRepo?space=${encoded}&repo=${did}`,
        {
          headers: authorized,
          status: 200,
        },
      );
      post(ex, `${runtime.target}/xrpc/com.atproto.space.importRepo`, {
        headers: destinationSession,
        status: 200,
      });
    },
  });
  const win = {
    transferStartSeq: run.transferStartSeq,
    transferEndSeq: run.transferEndSeq,
  };
  const def = spacesLeg(run.records, run.destinationMarks, win);
  assert.deepEqual([def.ok, def.step], [false, "await-space-other-method"]);
  assert.throws(
    () =>
      admitDepartureSpacesOperations(
        run.operationAttempts,
        run.records,
        run.destinationMarks,
        win,
      ),
    /space-other-method/,
  );
  const withMode = { ...win, spacesMode: "with-spaces" };
  assert.equal(spacesLeg(run.records, run.destinationMarks, withMode).ok, true);
  const remaining = admitDepartureSpacesOperations(
    run.operationAttempts,
    run.records,
    run.destinationMarks,
    withMode,
  );
  assert.equal(remaining.length, 4);
  assert.ok(remaining.every((a) => !a.pathname.includes(".space.")));
});

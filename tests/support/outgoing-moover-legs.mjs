import assert from "node:assert/strict";
import {
  hasDpopError,
  matchDepartureAttempts,
} from "./helpers/outgoing-moover.mjs";
import { isStepToken } from "./outgoing-moover-preflight.mjs";
import {
  evaluateSpacesAdmission,
  isHeaderNonceChallenge,
  isNonceChallenge,
  spaceKinds,
  withSpacesTransferKinds,
} from "./outgoing-moover-traffic.mjs";

// The A0' legs: PAR, callback, code exchange, sessions and the zero-move
// buckets (carried from the old preflight), then the refresh, the resource
// nonce challenges, the Spaces counts, the unchanged canonical head and the
// control run's two refusals. A leg is a pure function of the records of
// `createTrafficRecorder(...).snapshot()` (the facts were captured when each
// response arrived, so no leg reads a body, a header or a browser) and of the
// runtime origins and fixture identity the recorder was built from. The head
// leg is the exception by design: it judges two independent reads that never
// pass through the browser.
//
// A leg returns frozen plain data and never throws on a failed rule:
//   { ok: true,  counts }
//   { ok: false, step, counts }
// `step` is the static step token of the first rule that failed (a closed
// grammar, never a URL, body or assertion message), and `counts` holds the
// count-only diagnostics of the leg under the receipt vocabulary
// (`preflightCountNames`). Counts are computed from the records before any
// rule runs, so a failing leg still reports them. A non-assertion error is a
// defect in the harness and propagates.
//
// The Space requests (kinds space-*) are owned by the per-load admission
// (`evaluateSpacesAdmission`, wrapped by `spacesLeg`) only when the run
// declares it with `spacesJudgedByRun`; they are then counted in no zero-move
// bucket. Without that declaration the zero-move leg refuses them.

const rejectionStatuses = [400, 401, 403];
const getSessionPath = "/xrpc/com.atproto.server.getSession";

function runLeg(counts, body) {
  let step = null;
  const reach = (name) => {
    assert.ok(isStepToken(name), `unknown step ${name}`);
    step = name;
  };
  try {
    body(reach);
    return Object.freeze({ ok: true, counts: Object.freeze(counts) });
  } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error;
    return Object.freeze({
      ok: false,
      step,
      counts: Object.freeze(counts),
    });
  }
}

// Projects a record onto the shape `matchDepartureAttempts` consumes: the
// terminal status and, for a rejection, the facts captured on arrival. A
// response-less record has no result, which the matcher refuses.
function attemptOf(record) {
  const { origin, pathname, method, facts } = record;
  return {
    origin,
    pathname,
    method,
    record,
    ...(facts !== null && {
      result: facts.rejection ?? { status: facts.status },
    }),
  };
}

const answered = (record) => record.facts !== null;

// `matchDepartureAttempts` for exactly one expected outcome, extended: after
// the first attempt with that outcome only further attempts with it may
// follow. Returns the attempts from the first success on.
function matchThenOnlySuccesses(attempts, expected) {
  const first = attempts.findIndex(
    ({ result }) => result?.status === expected.outcome,
  );
  matchDepartureAttempts(
    first === -1 ? attempts : attempts.slice(0, first + 1),
    [expected],
  );
  const rest = attempts.slice(first + 1);
  assert.ok(
    rest.every(({ result }) => result?.status === expected.outcome),
    "every attempt after the first success was also a success",
  );
  return attempts.slice(first);
}

const issuerWrite = (pathname) => (record) =>
  record.kind === "issuer-write" && record.pathname === pathname;

// PAR: every responded PAR carries a DPoP proof, and the issued sequence is at
// most one use_dpop_nonce challenge, then exactly one 201, then nothing.
export function parLeg(records, runtime) {
  const requests = records.filter(issuerWrite("/oauth/par"));
  const responded = requests.filter(answered);
  const withStatus = (status) =>
    responded.filter(({ facts }) => facts.status === status).length;
  const counts = {
    "par-requests": requests.length,
    "par-responded": responded.length,
    "par-201": withStatus(201),
    "par-400": withStatus(400),
  };
  return runLeg(counts, (reach) => {
    reach("await-par-leg");
    assert.ok(
      responded.length > 0,
      "the fork authorization used the issuer PAR endpoint",
    );
    const observed = requests.map(attemptOf);
    const rejected = observed
      .map(({ result }) => result)
      .filter((result) => result && rejectionStatuses.includes(result.status));
    // A response whose read budget expired has every fact unread, the proof
    // included. The rejection's own tokens are judged before the proof so an
    // unread rejection is named as one.
    reach("await-par-challenge-read");
    assert.ok(
      rejected.every(({ bodyRead }) => bodyRead),
      "every rejected PAR was classified when it arrived",
    );
    reach("await-par-challenge-nonce");
    assert.ok(
      rejected.every(({ nonce }) => nonce),
      "every rejected PAR carried a DPoP nonce header",
    );
    reach("await-par-leg");
    assert.ok(
      responded.every(({ facts }) => facts.proof === true),
      "every responded PAR carried a DPoP proof",
    );
    reach("await-par-challenge-shape");
    matchDepartureAttempts(observed, [
      {
        origin: runtime.issuer,
        pathname: "/oauth/par",
        method: "POST",
        outcome: 201,
      },
    ]);
  });
}

// Callback: the first answered GET of the fork's /oauth/callback succeeded.
export function callbackLeg(records) {
  return runLeg({}, (reach) => {
    reach("await-callback-leg");
    const callback = records.find(
      (record) =>
        record.role === "fork" &&
        record.method === "GET" &&
        record.pathname === "/oauth/callback" &&
        answered(record),
    );
    assert.ok(callback, "the OAuth callback GET must return to the fork");
    assert.ok(
      callback.facts.status >= 200 && callback.facts.status < 400,
      "the OAuth callback must succeed",
    );
  });
}

// Code exchange: a 200 authorization_code grant with a DPoP proof and a token
// body naming the fixture DID. A nonce challenge or another rejection may
// precede it; the count is how many such grants were observed. The token must
// carry the Space permission the user approved: the managed PDS answers the
// fork's Spaces reads, which would be a leak without it.
export function codeExchangeLeg(records, runtime) {
  const grants = records.filter(
    (record) =>
      issuerWrite("/oauth/token")(record) &&
      record.grantType === "authorization_code" &&
      record.facts?.status === 200 &&
      record.facts.proof === true &&
      record.facts.tokenSub === runtime.did,
  );
  return runLeg({ "code-grants": grants.length }, (reach) => {
    reach("await-code-exchange-leg");
    assert.ok(
      grants.length > 0,
      "no successful DPoP code exchange for the fixture DID",
    );
    reach("await-code-exchange-spaces-scope");
    assert.ok(
      grants.every(({ facts }) => facts.spacesGranted === true),
      "every sign-in was granted the Space permission its reads rely on",
    );
  });
}

// The terminal OAuth legs of the sign-in as one stage result: PAR, callback,
// then the code exchange. The first failing leg decides; counts of every leg
// that ran are kept.
export function terminalOauthLeg(records, runtime) {
  let counts = {};
  for (const result of [
    parLeg(records, runtime),
    callbackLeg(records),
    codeExchangeLeg(records, runtime),
  ]) {
    counts = { ...counts, ...result.counts };
    if (!result.ok)
      return Object.freeze({
        ok: false,
        step: result.step,
        counts: Object.freeze(counts),
      });
  }
  return Object.freeze({ ok: true, counts: Object.freeze(counts) });
}

// The records of each fork document load, in order. Records before the first
// main-frame navigation to the fork origin form a load of their own, so a
// request outside any load is still judged.
function splitLoads(records) {
  const loads = [[]];
  for (const record of records) {
    if (record.navigation && record.role === "fork") loads.push([]);
    loads.at(-1).push(record);
  }
  return loads;
}

// Sessions: in every document load that reads the session over DPoP, the
// reads are at most one use_dpop_nonce challenge, then only 200s (the fork
// reads the session more than once per load). Every 200 from the first on is
// proofed and names the fixture identity, read when it arrived. At least one
// load must read the session.
export function sessionsLeg(records, identity) {
  const reads = splitLoads(records)
    .map((load) =>
      load
        .filter(
          (record) =>
            record.kind === "xrpc-read" &&
            record.role === "managed" &&
            record.method === "GET" &&
            record.pathname === getSessionPath,
        )
        .map(attemptOf),
    )
    .filter((load) => load.length > 0);
  return runLeg({}, (reach) => {
    reach("await-session-accepted");
    assert.ok(reads.length > 0, "no document load read the session");
    const accepted = reads.flatMap((load) =>
      matchThenOnlySuccesses(load, {
        origin: load[0].origin,
        pathname: getSessionPath,
        method: "GET",
        outcome: 200,
      }),
    );
    for (const { record } of accepted) {
      reach("await-session-dpop-header");
      assert.ok(record.facts.proof === true);
      reach("await-session-body-read");
      assert.ok(record.facts.session, "the session body was read on arrival");
      assert.equal(record.facts.session.did, identity.did);
      assert.equal(record.facts.session.handle, identity.handle);
    }
  });
}

// Zero move, one step token per bucket, in the order of the old accounting.
// Every bucket count is computed before any rule runs.
//
// The Spaces kinds belong to no bucket here: a run whose closing stage
// judges them with `spacesLeg` on the same snapshot says so with
// `spacesJudgedByRun`. Without it any Spaces request is refused, so a caller
// no rule admits them for (the departure, the control) fails closed.
export function zeroMoveLeg(records, { spacesJudgedByRun = false } = {}) {
  const ofKind = (...kinds) =>
    records.filter(({ kind }) => kinds.includes(kind));
  const foreign = records.filter(({ role }) => role === "foreign");
  const foreignResponded = foreign.filter(answered);
  const unlistedForeign = ofKind("foreign-unlisted");
  const writes = ofKind("move-write-candidate");
  const unexpected = ofKind("write-unexpected");
  const plcOther = ofKind("plc-other");
  const unlistedReads = ofKind("xrpc-unlisted");
  const spacesRequests = ofKind(...spaceKinds);
  const spaceTransferRequests = ofKind(...withSpacesTransferKinds);
  const counts = {
    "plc-reads": ofKind("plc-document-read").length,
    "foreign-attempts": foreign.length,
    "foreign-responded": foreignResponded.length,
    "move-writes": writes.length,
    "unexpected-writes": unexpected.length,
    "plc-other": plcOther.length,
    "xrpc-unlisted": unlistedReads.length,
  };
  return runLeg(counts, (reach) => {
    reach("await-zero-move-foreign");
    assert.equal(
      unlistedForeign.length,
      0,
      "every foreign request must be an exact tolerated fork or directory request",
    );
    assert.equal(
      foreignResponded.length,
      0,
      "no foreign request may receive a response",
    );
    reach("await-zero-move-writes");
    assert.equal(
      writes.length,
      0,
      "any non-GET XRPC request is a move write candidate",
    );
    reach("await-zero-move-unexpected");
    assert.equal(
      unexpected.length,
      0,
      "writes outside the issuer write allowlist",
    );
    reach("await-zero-move-plc");
    assert.equal(
      plcOther.length,
      0,
      "the only tolerated PLC request is the fixture's DID-document read",
    );
    reach("await-zero-move-xrpc");
    assert.equal(
      unlistedReads.length,
      0,
      "unexpected XRPC read outside the per-origin readable map",
    );
    reach("await-zero-move-spaces");
    assert.ok(
      (spacesJudgedByRun || spacesRequests.length === 0) &&
        spaceTransferRequests.length === 0,
      "a Spaces request with no stated judge: no rule admits it for this caller",
    );
  });
}

const tokenWrite = issuerWrite("/oauth/token");
const isNonceHeaderChallenge = (record) =>
  hasDpopError(record.facts?.rejection?.wwwAuthenticate, "use_dpop_nonce");
const isNonceRejection = (record) =>
  record.facts?.rejection?.error === "use_dpop_nonce";

// Refresh: the fork's reload after the idle produced exactly one 200
// refresh_token grant with a DPoP proof and the fixture `sub`, at most one
// use_dpop_nonce challenge before it and nothing after it, and no
// authorization_code grant requested from the first refresh request on. The
// reload is the first fork main-frame navigation recorded after `resumeSeq`
// (the recorder position taken just before it); it must exist and every
// refresh_token request must follow it. Every token-endpoint rejection was
// classified on arrival (its body read finished), and a challenge before the
// grant was answered before the grant request was sent.
// `token-nonce-challenges` counts the responses of the whole token endpoint
// that carry a nonce challenge in the JSON error or the WWW-Authenticate
// header, whatever the grant, because the pass pattern bounds the endpoint,
// not the refresh.
export function refreshLeg(records, runtime, resumeSeq) {
  assert.ok(
    Number.isInteger(resumeSeq),
    "the idle reload position is required",
  );
  const tokens = records.filter(tokenWrite);
  const refreshes = tokens.filter(
    ({ grantType }) => grantType === "refresh_token",
  );
  const granted = refreshes.filter(
    ({ facts }) =>
      facts?.status === 200 &&
      facts.proof === true &&
      facts.tokenSub === runtime.did,
  );
  const counts = {
    "refresh-grants": granted.length,
    "token-nonce-challenges": tokens.filter(
      (record) => isNonceRejection(record) || isNonceHeaderChallenge(record),
    ).length,
  };
  return runLeg(counts, (reach) => {
    reach("await-refresh-leg");
    assert.ok(refreshes.length > 0, "no refresh_token request was observed");
    reach("await-refresh-after-idle");
    const reload = records.find(
      ({ navigation, role, seq }) =>
        navigation === true && role === "fork" && seq > resumeSeq,
    );
    assert.ok(reload, "the reload after the idle was recorded");
    assert.ok(
      refreshes.every(({ seq }) => seq > reload.seq),
      "every refresh_token request follows the reload after the idle",
    );
    reach("await-token-challenge-read");
    assert.ok(
      tokens
        .filter(({ facts }) => facts?.rejection)
        .every(({ facts }) => facts.rejection.bodyRead === true),
      "every token endpoint rejection was classified when it arrived",
    );
    reach("await-refresh-challenge-shape");
    const [grant] = matchDepartureAttempts(refreshes.map(attemptOf), [
      {
        origin: runtime.issuer,
        pathname: "/oauth/token",
        method: "POST",
        outcome: 200,
      },
    ]);
    assert.ok(
      refreshes
        .slice(0, refreshes.indexOf(grant.record))
        .every(({ facts }) => facts?.status === 400),
      "only a 400 use_dpop_nonce may precede the refresh grant",
    );
    assert.ok(
      refreshes
        .slice(0, refreshes.indexOf(grant.record))
        .every(
          ({ answeredSeq }) =>
            answeredSeq !== null && answeredSeq < grant.record.seq,
        ),
      "a challenge before the refresh grant was answered before the grant was sent",
    );
    reach("await-refresh-dpop-header");
    assert.ok(grant.record.facts.proof === true);
    reach("await-refresh-subject");
    assert.equal(grant.record.facts.tokenSub, runtime.did);
    reach("await-refresh-spaces-scope");
    assert.equal(grant.record.facts.spacesGranted, true);
    reach("await-refresh-no-code-grant");
    assert.ok(
      !tokens.some(
        (record) =>
          record.grantType === "authorization_code" &&
          record.seq > refreshes[0].seq,
      ),
      "no authorization_code grant follows the refresh",
    );
  });
}

// Resource nonce challenges: every answered managed-origin 401 was classified
// on arrival (its body was read, or its header alone names a nonce challenge),
// so no other refusal hides behind an unread body. A
// use_dpop_nonce challenge (by its JSON error or its WWW-Authenticate
// challenge, as the departure matcher reads it) carried the DPoP-Nonce
// header, and the challenges are at most one per document load that holds a
// session (the pass pattern's relation, not a per-load maximum). A load holds
// a session when it read the session body, as in the Spaces admission.
export function resourceNonceLeg(records) {
  const challenges = records.filter(
    (record) =>
      record.role === "managed" &&
      record.facts?.status === 401 &&
      (isNonceRejection(record) || isNonceHeaderChallenge(record)),
  );
  const loadsWithSession = splitLoads(records).filter((load) =>
    load.some(
      (record) =>
        record.kind === "xrpc-read" &&
        record.method === "GET" &&
        record.role === "managed" &&
        record.pathname === getSessionPath &&
        record.facts?.session,
    ),
  ).length;
  const counts = {
    "pds-nonce-challenges": challenges.length,
    "loads-with-session": loadsWithSession,
  };
  return runLeg(counts, (reach) => {
    reach("await-resource-nonce-read");
    assert.ok(
      records
        .filter(
          (record) => record.role === "managed" && record.facts?.status === 401,
        )
        .every(
          (record) =>
            record.facts.rejection.bodyRead === true ||
            isHeaderNonceChallenge(record),
        ),
      "every managed 401 was classified when it arrived",
    );
    reach("await-resource-nonce-header");
    assert.ok(
      challenges.every(({ facts }) => facts.rejection.nonce),
      "every resource challenge carried a DPoP nonce header",
    );
    reach("await-resource-nonce-count");
    assert.ok(
      challenges.length <= loadsWithSession,
      "at most one resource nonce challenge per document load with a session",
    );
  });
}

// Spaces counts: the per-load admission (`evaluateSpacesAdmission`) holds,
// every document load with a session sent exactly one logical managed read
// (the admission lets a read follow only its own load's answered post, so one
// read per load also means one post per load), and the destination probe was
// sent once (or, under D-CR-2 outward departure with `transferStartSeq`, once
// before transfer plus at most one refused destination probe inside transfer,
// with the new account's session).
// A failed admission names its rule as the step. The counts are taken from the
// records, with a nonce challenge that precedes a read folded into that read.
export function spacesLeg(
  records,
  destinationMarks,
  {
    transferStartSeq = null,
    transferEndSeq = null,
    spacesMode = "no-spaces",
  } = {},
) {
  const ofKind = (kind) => records.filter((record) => record.kind === kind);
  const counts = {
    "spaces-managed-posts": ofKind("space-managed-post").length,
    "spaces-managed-reads": ofKind("space-managed-read").filter(
      (record) => !isNonceChallenge(record),
    ).length,
    "spaces-target-posts": ofKind("space-target-post").length,
  };
  return runLeg(counts, (reach) => {
    const admission = evaluateSpacesAdmission(records, destinationMarks, {
      transferStartSeq,
      transferEndSeq,
      spacesMode,
    });
    reach(admission.ok ? "await-spaces-admission" : `await-${admission.rule}`);
    assert.ok(admission.ok, "the per-load Spaces admission holds");
    reach("await-spaces-managed-per-load");
    const { loadsWithSession, managedReads } = admission.counts;
    assert.ok(loadsWithSession > 0, "a load with a session was observed");
    assert.equal(managedReads, loadsWithSession);
    reach("await-spaces-target-post");
    if (transferStartSeq !== null) {
      const preTransferTargetPosts = ofKind("space-target-post").filter(
        (record) => record.seq < transferStartSeq,
      ).length;
      assert.equal(preTransferTargetPosts, 1);
      const maxTargets = spacesMode === "with-spaces" ? 3 : 2;
      assert.ok(
        admission.counts.targetPosts >= 1 &&
          admission.counts.targetPosts <= maxTargets,
      );
    } else {
      assert.equal(admission.counts.targetPosts, 1);
    }
  });
}

// Operation filter for outward departure (`onlyOperations`): verifies every
// recorded Spaces request satisfies `evaluateSpacesAdmission`. In "no-spaces"
// mode, strips ONLY `space-managed-post` and `space-target-post`. In
// "with-spaces" mode, also strips recorder-verified `space-target-import-meta`
// and `space-target-import-repo` POSTs so `matchDepartureAttempts` validates
// the remaining standard migration writes without duplicating Spaces rules.
const admittedSpacesPostKinds = new Set([
  "space-managed-post",
  "space-target-post",
]);
const admittedWithSpacesPostKinds = new Set([
  ...admittedSpacesPostKinds,
  "space-target-import-meta",
  "space-target-import-repo",
]);

function recordForAttempt(attempt, records) {
  if (Number.isInteger(attempt.seq))
    return records.find((record) => record.seq === attempt.seq);
  assert.ok(
    Number.isInteger(attempt.ordinal),
    "each operation attempt must carry a recorder seq or ordinal",
  );
  return records.filter(
    (record) =>
      record.origin === attempt.origin &&
      record.pathname === attempt.pathname &&
      record.method === attempt.method,
  )[attempt.ordinal];
}

export function admitDepartureSpacesOperations(
  attempts,
  records,
  destinationMarks = [],
  {
    transferStartSeq = null,
    transferEndSeq = null,
    spacesMode = "no-spaces",
  } = {},
) {
  const admission = evaluateSpacesAdmission(records, destinationMarks, {
    transferStartSeq,
    transferEndSeq,
    spacesMode,
  });
  assert.ok(
    admission.ok,
    `departure Spaces admission failed: ${admission.rule ?? "unknown"}`,
  );
  assert.ok(
    admission.counts.loadsWithSession > 0 &&
      admission.counts.managedReads === admission.counts.loadsWithSession,
    "every session load must complete its managed Spaces probe",
  );
  const stripKinds =
    spacesMode === "with-spaces"
      ? admittedWithSpacesPostKinds
      : admittedSpacesPostKinds;
  return attempts.filter((attempt) => {
    const record = recordForAttempt(attempt, records);
    assert.ok(record, "operation attempt must match a recorded request");
    return !stripKinds.has(record.kind);
  });
}

// Head unchanged: the independent reads after the wizard was staged equal the
// baseline. `baseline` and `observed` are plain
// `{ managedStatus, targetStatus, head: { cid, operation } }` values read
// outside the browser: the managed host still reports the account active,
// the move target still has no repo, and the PLC head is the same operation.
export function headUnchangedLeg(baseline, observed) {
  return runLeg({}, (reach) => {
    reach("await-managed-repo-status");
    assert.equal(observed.managedStatus, "active");
    assert.equal(observed.managedStatus, baseline.managedStatus);
    reach("await-move-target-repo-status");
    assert.equal(observed.targetStatus, "not-found");
    assert.equal(observed.targetStatus, baseline.targetStatus);
    reach("await-canonical-head-read");
    // A missing head on both sides must not read as an unchanged one.
    assert.equal(typeof observed.head?.cid, "string");
    assert.deepEqual(observed.head, baseline.head);
  });
}

// The control run's origins of the production services the fork would fall
// back to if its configured resolver or directory were refused. They are
// supplied by the caller (the control variant owns the wrong configuration);
// each must be a bare origin, and none may be a runtime origin.
function assertProductionOrigins(records, production, runtime) {
  for (const list of [
    production.resolverOrigins,
    production.directoryOrigins,
  ]) {
    assert.ok(Array.isArray(list) && list.length > 0);
    for (const origin of list) {
      assert.equal(new URL(origin).origin, origin);
      assert.ok(!Object.values(runtime).includes(origin));
    }
  }
  assert.ok(Array.isArray(records));
}

const attemptsTo = (records, origins) =>
  records.filter(({ origin }) => origins.includes(origin));
const parRequests = (records) =>
  records.filter(issuerWrite("/oauth/par")).length;
const codeRequests = (records) =>
  records.filter(
    (record) => tokenWrite(record) && record.grantType === "authorization_code",
  ).length;

// Control, resolver half: with the fork's handle resolver configured wrong,
// the sign-in never reached the issuer (no PAR, no authorization-code grant
// requested) and nothing was attempted at a production resolver origin, even
// a request that never got a response.
export function controlResolverLeg(records, production, runtime) {
  assertProductionOrigins(records, production, runtime);
  const counts = {
    "par-requests": parRequests(records),
    "code-grants": codeRequests(records),
    "production-resolver-attempts": attemptsTo(
      records,
      production.resolverOrigins,
    ).length,
  };
  return runLeg(counts, (reach) => {
    reach("await-control-resolver-production");
    assert.equal(counts["production-resolver-attempts"], 0);
    reach("await-control-resolver-par");
    assert.equal(counts["par-requests"], 0);
    reach("await-control-resolver-code");
    assert.equal(counts["code-grants"], 0);
    reach("await-control-resolver-navigation");
    assert.ok(
      !records.some(
        ({ navigation, role }) => navigation === true && role === "issuer",
      ),
      "the sign-in never navigated to the issuer",
    );
  });
}

// Control, directory half: with the fork's PLC directory configured wrong,
// nothing was attempted at a production directory origin, and the fork never
// read the sandbox PLC directory (the recorder sees only what the fork's
// browser requests; the baseline reads are made outside it).
export function controlDirectoryLeg(records, production, runtime) {
  assertProductionOrigins(records, production, runtime);
  const counts = {
    "production-directory-attempts": attemptsTo(
      records,
      production.directoryOrigins,
    ).length,
    "sandbox-plc-reads-from-fork": records.filter(({ role }) => role === "plc")
      .length,
  };
  return runLeg(counts, (reach) => {
    reach("await-control-directory-production");
    assert.equal(counts["production-directory-attempts"], 0);
    reach("await-control-directory-plc");
    assert.equal(counts["sandbox-plc-reads-from-fork"], 0);
  });
}

// Control, positive evidence: the fork's own attempt went to the origin the
// control runtime configured wrong (for the handle attempt its handle
// resolver's resolveHandle read, for the DID attempt its PLC directory's
// document read), and only ever as reads. Without this a sign-in that never
// resolved anything would pass the refusal legs vacuously. The wrong origin
// is not a runtime origin, so the recorder classes these requests foreign;
// the caller keeps them out of `zeroMoveLeg` and this leg accounts for them.
// Because it is the only accounting those requests get, it admits nothing
// else: every request at the wrong origin must be a read of the attempt path
// or of one of `earlierPathnames` (the attempts of earlier stages, which the
// recorder's snapshot still holds). With `fixtureHandlePathname` the caller
// also binds the handle attempt: a read of that path whose handle parameter
// was the fixture handle (the recorder's `handleMatches`) must be among them.
export function controlAttemptLeg(
  records,
  wrongOrigin,
  attemptPathname,
  earlierPathnames = [],
  { fixtureHandlePathname = null } = {},
) {
  assert.equal(new URL(wrongOrigin).origin, wrongOrigin);
  assert.ok(attemptPathname.startsWith("/"));
  for (const earlier of earlierPathnames) assert.ok(earlier.startsWith("/"));
  const expectedPathnames = new Set([attemptPathname, ...earlierPathnames]);
  const atWrongOrigin = records.filter(({ origin }) => origin === wrongOrigin);
  return runLeg({}, (reach) => {
    reach("await-control-attempt-at-wrong-origin");
    assert.ok(
      atWrongOrigin.some(
        ({ method, pathname }) =>
          method === "GET" && pathname === attemptPathname,
      ),
      "the fork attempted the configured wrong origin",
    );
    if (fixtureHandlePathname !== null) {
      reach("await-control-attempt-fixture-handle");
      assert.ok(
        atWrongOrigin.some(
          ({ method, pathname, handleMatches }) =>
            method === "GET" &&
            pathname === fixtureHandlePathname &&
            handleMatches === true,
        ),
        "the fork's handle attempt asked for the fixture handle",
      );
    }
    reach("await-control-wrong-origin-reads-only");
    assert.ok(
      atWrongOrigin.every(({ method }) => method === "GET"),
      "nothing but reads reached the wrong origin",
    );
    reach("await-control-wrong-origin-expected-only");
    assert.ok(
      atWrongOrigin.every(({ pathname }) => expectedPathnames.has(pathname)),
      "nothing but the expected attempts reached the wrong origin",
    );
  });
}

import assert from "node:assert/strict";
import { matchDepartureAttempts } from "./helpers/outgoing-moover.mjs";
import { isStepToken } from "./outgoing-moover-preflight.mjs";

// The A0' legs, carried part: PAR, callback, code exchange, sessions and the
// zero-move buckets. A leg is a pure function of the records of
// `createTrafficRecorder(...).snapshot()` (the facts were captured when each
// response arrived, so no leg reads a body, a header or a browser) and of the
// runtime origins and fixture identity the recorder was built from.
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
// The Space requests (kinds space-*) are not judged here: the per-load
// admission (`evaluateSpacesAdmission`) owns them, and they are not counted in
// any zero-move bucket.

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
// precede it; the count is how many such grants were observed.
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
export function zeroMoveLeg(records) {
  const ofKind = (...kinds) =>
    records.filter(({ kind }) => kinds.includes(kind));
  const foreign = records.filter(({ role }) => role === "foreign");
  const foreignResponded = foreign.filter(answered);
  const unlistedForeign = ofKind("foreign-unlisted");
  const writes = ofKind("move-write-candidate");
  const unexpected = ofKind("write-unexpected");
  const plcOther = ofKind("plc-other");
  const unlistedReads = ofKind("xrpc-unlisted");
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
  });
}

import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "../../../tests/support/helpers/incoming-arrival-fixture.mjs";
import { incomingHttp } from "../../../tests/support/helpers/incoming-http.mjs";
import { query } from "../../../tests/support/database-fixture.mjs";
import * as plc from "@did-plc/lib";
import { incomingHandoffMethod } from "../../../dist/src/features/external-migration/incoming-authorization.js";
import { DomainError } from "../../../dist/src/accounts/errors.js";

const prepareBody = (f) => ({ did: f.did, handle: "destination.example.test" });
const secretFree = (text, secrets) => {
  for (const secret of secrets) assert.equal(text.includes(secret), false);
};

/** Prepare through the route, then admit the source-signed handoff: the arrival
 * is claimed and the DID is held. */
async function claim(f, h) {
  const prepared = (await h.browser("/incoming/prepare", prepareBody(f))).json;
  const operation = await plc.signOperation(prepared.handoff, f.source);
  await f.composed.admitIncoming(f.request, {
    operationId: prepared.operationId,
    method: incomingHandoffMethod,
    body: { operation },
    presentation: await f.credential(),
    arrivalCode: prepared.arrivalCode,
  });
  return prepared;
}
const version = async (f, operationId) =>
  (await f.arrivals.readArrivalAggregate(operationId, f.principal.userId))
    .arrival.version;

test("prepare is strict, proof-gated, no-store and returns the code once", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const body = { handle: "destination.example.test" };
  // Unknown fields, a missing DID or a missing proof field are the same stable 400.
  for (const bad of [
    { ...prepareBody(f), email: "someone@example.test" },
    { ...prepareBody(f), userId: "destination-user" },
    body,
  ]) {
    const refused = await h.browser("/incoming/prepare", bad);
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error, "InvalidRequest");
  }
  // A body without the proof fields never reaches a code check.
  const noCsrf = await h.call("/incoming/prepare", {
    headers: { origin: f.config.issuer },
    json: { ...prepareBody(f), otp: "fresh-otp" },
  });
  assert.equal(noCsrf.status, 400);
  assert.equal(f.verifications(), 0);
  // Cross-origin and wrong-CSRF requests are refused before any code is checked.
  const crossOrigin = await h.browser("/incoming/prepare", prepareBody(f), {
    origin: "https://evil.example.test",
  });
  assert.equal(crossOrigin.status, 400);
  assert.equal(crossOrigin.json.error, "InvalidRequest");
  const wrongCsrf = await h.browser("/incoming/prepare", prepareBody(f), {
    csrf: "forged",
  });
  assert.equal(wrongCsrf.status, 400);
  assert.equal(f.verifications(), 0);
  const stale = await h.browser("/incoming/prepare", prepareBody(f), {
    otp: "stale",
  });
  assert.equal(stale.status, 403);
  assert.equal(stale.json.error, "ArrivalProofRequired");
  assert.equal(f.reservations(), 0);
  const ok = await h.browser("/incoming/prepare", prepareBody(f));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["cache-control"], "no-store");
  assert.equal(typeof ok.json.arrivalCode, "string");
  assert.equal(typeof ok.json.operationId, "string");
  assert.equal(ok.json.version >= 1, true);
  assert.equal(ok.json.entrywayDid, f.config.serviceDid);
  // Only the hash is stored.
  const stored = await query(f.db, "SELECT * FROM arrival_code");
  assert.equal(JSON.stringify(stored).includes(ok.json.arrivalCode), false);
  // An unclaimed preparation holds nothing: preparing again replaces it with a
  // new operation and code, and the earlier row is deleted.
  const replay = await h.browser("/incoming/prepare", prepareBody(f));
  assert.equal(replay.status, 200);
  assert.notEqual(replay.json.operationId, ok.json.operationId);
  assert.notEqual(replay.json.arrivalCode, ok.json.arrivalCode);
  const live = await query(f.db, "SELECT operation_id FROM arrivals");
  assert.deepEqual(
    live.map((row) => row.operation_id),
    [replay.json.operationId],
  );
});

test("a form post renders the one-time page, no-store, and failures render stable pages", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const ok = await h.call("/incoming/prepare", {
    headers: { origin: f.config.issuer },
    form: {
      csrf: f.request.body.csrf,
      otp: "fresh-otp",
      ...prepareBody(f),
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["cache-control"], "no-store");
  assert.match(ok.headers["content-type"], /text\/html/);
  assert.match(ok.text, /shown once/);
  const refused = await h.call("/incoming/prepare", {
    headers: { origin: f.config.issuer },
    form: { csrf: f.request.body.csrf, otp: "stale", ...prepareBody(f) },
  });
  assert.equal(refused.status, 403);
  assert.match(refused.text, /Verify the destination email again/);
});

test("renew is proof-gated, version-checked, no-store and returns a replacement code", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const prepared = (await h.browser("/incoming/prepare", prepareBody(f))).json;
  const stale = await h.browser(
    "/incoming/renew",
    { operationId: prepared.operationId, expectedVersion: prepared.version },
    { otp: "stale" },
  );
  assert.equal(stale.status, 403);
  assert.equal(stale.json.error, "ArrivalProofRequired");
  const wrongVersion = await h.browser("/incoming/renew", {
    operationId: prepared.operationId,
    expectedVersion: prepared.version + 5,
  });
  assert.equal(wrongVersion.status, 409);
  assert.equal(wrongVersion.json.error, "OperationConflict");
  const renewed = await h.browser("/incoming/renew", {
    operationId: prepared.operationId,
    expectedVersion: prepared.version,
  });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.headers["cache-control"], "no-store");
  assert.notEqual(renewed.json.arrivalCode, prepared.arrivalCode);
  assert.equal(renewed.json.version > prepared.version, true);
  assert.deepEqual(Object.keys(renewed.json).sort(), [
    "arrivalCode",
    "expiresAt",
    "operationId",
    "version",
  ]);
});

test("a wrong owner and an unknown operation are the same 404 on every saved-user route", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const prepared = (await h.browser("/incoming/prepare", prepareBody(f))).json;
  const results = [];
  for (const [path, extra] of [
    ["/incoming/renew", { expectedVersion: prepared.version }],
    ["/incoming/cancel", { expectedVersion: prepared.version }],
    ["/incoming/recover", { expectedVersion: prepared.version }],
    ["/incoming/activate", { expectedVersion: prepared.version }],
    ["/incoming/resume", { otp: undefined }],
  ]) {
    const unknown = await h.browser(path, {
      operationId: "no-such-operation",
      ...extra,
    });
    f.principal.userId = "someone-else";
    const stranger = await h.browser(path, {
      operationId: prepared.operationId,
      ...extra,
    });
    f.principal.userId = "destination-user";
    assert.equal(unknown.status, 404, path);
    assert.equal(unknown.json.error, "AccountNotFound", path);
    assert.equal(stranger.status, 404, path);
    assert.deepEqual(stranger.json, unknown.json, path);
    results.push(path);
  }
  assert.equal(results.length, 5);
  // The status page gives the same answer.
  const unknownPage = await h.call("/incoming?operationId=nope", {
    method: "GET",
  });
  f.principal.userId = "someone-else";
  const strangerPage = await h.call(
    `/incoming?operationId=${prepared.operationId}`,
    { method: "GET" },
  );
  f.principal.userId = "destination-user";
  assert.equal(unknownPage.status, 404);
  assert.equal(strangerPage.status, 404);
  assert.equal(strangerPage.text, unknownPage.text);
});

test("cancel deletes an unclaimed preparation, refuses a claimed arrival and then finds nothing", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const prepared = (await h.browser("/incoming/prepare", prepareBody(f))).json;
  const input = {
    operationId: prepared.operationId,
    expectedVersion: prepared.version,
  };
  const cancelled = await h.browser("/incoming/cancel", input);
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await query(f.db, "SELECT * FROM arrivals"), []);
  assert.deepEqual(await query(f.db, "SELECT * FROM arrival_code"), []);
  const repeat = await h.browser("/incoming/cancel", input);
  assert.equal(repeat.status, 404);
  assert.equal(repeat.json.error, "AccountNotFound");
  // Once a handoff is admitted the claim exists and cancel refuses.
  const claimed = await claim(f, h);
  const refused = await h.browser("/incoming/cancel", {
    operationId: claimed.operationId,
    expectedVersion: await version(f, claimed.operationId),
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, "OperationRecoveryRequired");
  const rows = await query(f.db, "SELECT cancelled_at FROM arrivals");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cancelled_at, null);
});

test("recover and activate refuse before binding and spend no backend effect", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const prepared = (await h.browser("/incoming/prepare", prepareBody(f))).json;
  const input = {
    operationId: prepared.operationId,
    expectedVersion: prepared.version,
  };
  const expected = {
    "/incoming/recover": "OperationConflict",
    "/incoming/activate": "OperationNoLongerPending",
  };
  for (const path of ["/incoming/recover", "/incoming/activate"]) {
    const refused = await h.browser(path, input);
    assert.equal(refused.status, 409, path);
    assert.equal(refused.json.error, expected[path], path);
  }
  assert.equal(f.backendState.activations, 0);
  assert.equal(f.backendState.creates, 0);
});

test("budgets: preparation shares the ordinary signup per-IP budget; other forms have no IP bucket", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  let last;
  for (let attempt = 0; attempt < 31; attempt++)
    last = await h.browser("/incoming/prepare", { bad: true });
  assert.equal(last.status, 429);
  assert.equal(last.json.error, "RateLimitExceeded");
  const keys = (
    await query(
      f.db,
      "SELECT key FROM key_value_state WHERE namespace = 'entryway:limits'",
    )
  ).map((row) => row.key);
  assert.ok(keys.some((key) => key.startsWith("signup-ip:")));
  assert.equal(
    keys.some((key) => key.startsWith("incoming-browser-ip")),
    false,
  );
  // No other browser form spends an IP bucket (per-user budgets still apply).
  for (let attempt = 0; attempt < 40; attempt++) {
    const refused = await h.browser("/incoming/renew", { bad: true });
    assert.equal(refused.status, 400);
  }
});

test("the status page shows only the saved user's facts and honest wording", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const prepared = (await h.browser("/incoming/prepare", prepareBody(f))).json;
  const start = await h.call("/incoming", { method: "GET" });
  assert.equal(start.status, 200);
  assert.equal(start.headers["cache-control"], "no-store");
  // The code field's script runs under this response's own nonce.
  const nonce = /<script nonce="([^"]+)">/.exec(start.text)?.[1];
  assert.ok(nonce);
  assert.match(start.text, /<input[^>]*data-otp-length="8"/);
  assert.ok(
    start.headers["content-security-policy"].includes(
      `script-src 'nonce-${nonce}'`,
    ),
  );
  const detail = await h.call(
    `/incoming?operationId=${encodeURIComponent(prepared.operationId)}`,
    { method: "GET" },
  );
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Prepared/);
  secretFree(detail.text, [prepared.arrivalCode, f.config.betterAuthSecret]);
  // A non-string selector is a stable 400, not a lookup.
  const array = await h.call("/incoming?operationId=a&operationId=b", {
    method: "GET",
  });
  assert.equal(array.status, 400);
});

test("code sends a fresh sign-in code only to the verified browser owner's own email, within budget", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const noCsrf = await h.call("/incoming/code", {
    headers: { origin: f.config.issuer },
    json: { csrf: "forged" },
  });
  assert.equal(noCsrf.status, 400);
  // An email or any other field is never accepted.
  const extra = await h.call("/incoming/code", {
    headers: { origin: f.config.issuer },
    json: { csrf: f.request.body.csrf, email: "someone@example.test" },
  });
  assert.equal(extra.status, 400);
  assert.equal(f.sentCodes.length, 0);
  const sent = [];
  for (let attempt = 0; attempt < 6; attempt++)
    sent.push(
      await h.call("/incoming/code", {
        headers: { origin: f.config.issuer },
        json: { csrf: f.request.body.csrf },
      }),
    );
  assert.deepEqual(
    sent.map((response) => response.status),
    [200, 200, 200, 200, 200, 429],
  );
  assert.equal(sent[0].headers["cache-control"], "no-store");
  assert.deepEqual(new Set(f.sentCodes), new Set([f.principal.email]));
  assert.equal(sent[5].json.error, "RateLimitExceeded");
});

test("a repeat prepare by the same saved user replaces an unclaimed preparation and is told the claimed arrival's ID", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const first = await claim(f, h);
  const snapshot = async () =>
    JSON.stringify([
      await query(f.db, "SELECT * FROM arrivals"),
      await query(f.db, "SELECT * FROM arrival_code"),
      await query(f.db, "SELECT * FROM arrival_reservations"),
    ]);
  const before = await snapshot();
  const reservations = f.reservations();
  const repeat = await h.browser("/incoming/prepare", prepareBody(f));
  // Same status and code as the existing refusal, with the ID added.
  assert.equal(repeat.status, 409);
  assert.equal(repeat.json.error, "OperationPending");
  assert.equal(repeat.headers["cache-control"], "no-store");
  assert.equal(repeat.json.operationId, first.operationId);
  assert.equal(repeat.json.version, await version(f, first.operationId));
  assert.equal(repeat.text.includes(first.arrivalCode), false);
  assert.equal(await snapshot(), before);
  assert.equal(f.reservations(), reservations);
  // The returned ID works for renew only where the arrival allows it; the
  // status page of the saved user shows it.
  const page = await h.call(`/incoming?operationId=${first.operationId}`, {
    method: "GET",
  });
  assert.equal(page.status, 200);
  // The HTML page shows the ID honestly and still no code.
  const form = await h.call("/incoming/prepare", {
    headers: { origin: f.config.issuer },
    form: {
      csrf: f.request.body.csrf,
      otp: "fresh-otp",
      ...prepareBody(f),
    },
  });
  assert.equal(form.status, 409);
  assert.match(form.text, /already have an incoming migration/);
  assert.equal(form.text.includes(first.operationId), true);
  assert.equal(form.text.includes(first.arrivalCode), false);
});

test("a repeat prepare gets no ID without the full proof, or for another user's arrival", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const first = await claim(f, h);
  const refusals = [
    await h.browser("/incoming/prepare", prepareBody(f), { otp: "stale" }),
    await h.browser("/incoming/prepare", prepareBody(f), { csrf: "forged" }),
    await h.browser("/incoming/prepare", prepareBody(f), {
      origin: "https://evil.example.test",
    }),
    await h.call("/incoming/prepare", {
      headers: { origin: f.config.issuer },
      json: { csrf: f.request.body.csrf, ...prepareBody(f) },
    }),
  ];
  for (const refusal of refusals) {
    assert.equal(refusal.json.operationId, undefined);
    assert.equal(refusal.text.includes(first.operationId), false);
  }
  // Another verified user repeating for the same DID: today's refusal, no ID.
  f.principal.userId = "someone-else";
  const stranger = await h.browser("/incoming/prepare", prepareBody(f));
  f.principal.userId = "destination-user";
  assert.equal(stranger.status >= 400 && stranger.status < 500, true);
  assert.equal(stranger.json.operationId, undefined);
  assert.equal(stranger.json.version, undefined);
  assert.equal(stranger.text.includes(first.operationId), false);
});

test("the existing ID is attached only to the OperationPending refusal of the user's own claimed arrival", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const first = await claim(f, h);
  const repeat = () => h.browser("/incoming/prepare", prepareBody(f));
  // The own claimed arrival is answered before anything is prepared. A repeat
  // that races past that read still must not leak the ID on other failures.
  const repeatPastEarlyRead = async () => {
    const read = f.arrivals.readArrivalAccess;
    let early = true;
    f.arrivals.readArrivalAccess = async (...args) => {
      if (!early) return read(...args);
      early = false;
      return null;
    };
    try {
      return await repeat();
    } finally {
      f.arrivals.readArrivalAccess = read;
    }
  };
  // An unrelated refusal or a server failure never carries the ID.
  const createArrival = f.arrivals.createArrival;
  f.arrivals.createArrival = async () => {
    throw new DomainError(
      "OperationRecoveryRequired",
      409,
      "Another operation is waiting",
    );
  };
  const unrelated = await repeatPastEarlyRead();
  assert.equal(unrelated.status, 409);
  assert.equal(unrelated.json.error, "OperationRecoveryRequired");
  assert.equal(unrelated.json.operationId, undefined);
  f.arrivals.createArrival = async () => {
    throw new Error("boom");
  };
  const failure = await repeatPastEarlyRead();
  assert.equal(failure.status, 500);
  assert.equal(failure.text.includes(first.operationId), false);
  f.arrivals.createArrival = createArrival;
  // If the lookup itself fails, the original refusal is still what the caller sees.
  const read = f.arrivals.readArrivalAccess;
  f.arrivals.readArrivalAccess = async () => {
    throw new Error("lookup failed");
  };
  const lookupFailed = await repeat();
  f.arrivals.readArrivalAccess = read;
  assert.equal(lookupFailed.status, 409);
  assert.equal(lookupFailed.json.error, "OperationPending");
  assert.equal(lookupFailed.json.operationId, undefined);
  // A cancelled arrival holds nothing and is not reported: preparing succeeds.
  await query(
    f.db,
    "UPDATE arrivals SET cancelled_at = 1, active = 0, did_root = NULL",
    [],
    "run",
  );
  const cancelled = await repeat();
  assert.equal(cancelled.status, 200);
  assert.notEqual(cancelled.json.operationId, first.operationId);
});

test("unavailable placement is recoverable and reveals a claimed arrival only to its verified owner", async (t) => {
  let available = true;
  let f;
  const placement = {
    async read() {
      return { id: "reservation" };
    },
    async beginSourceHandoff(owner, _id, input) {
      return {
        kind: "dispatched",
        attempt: await f.store.beginExternal(owner, input),
      };
    },
    async resolveAuthenticated() {
      return {
        id: "pds1",
        revision: 1,
        did: "did:web:destination.example.test",
        url: "https://destination.example.test",
        internalUrl: "https://destination.example.test",
      };
    },
    async resolveMigration() {
      return {
        id: "pds1",
        url: "https://destination.example.test",
        internalUrl: "https://destination.example.test",
        did: "did:web:destination.example.test",
        adminPassword: "fixture",
        stagedIncomingMigration: false,
      };
    },
    async resolve() {
      return {
        revision: 1,
        url: "https://destination.example.test",
        stagedIncomingMigration: false,
      };
    },
    async reserve() {
      return { revision: 1, public_target: "https://destination.example.test" };
    },
    async offer() {
      if (!available) throw new Error("PdsLifecycleIneligible");
      return {
        id: "pds1",
        url: "https://destination.example.test",
        revision: 1,
        stagedIncomingMigration: false,
      };
    },
  };
  f = await fixture(t, "modern", "", "", { placement });
  const h = await incomingHttp(t, f);
  available = false;
  const empty = await h.browser("/incoming/prepare", prepareBody(f));
  assert.equal(empty.status, 409);
  assert.equal(empty.json.error, "PdsLifecycleIneligible");
  assert.equal(empty.json.operationId, undefined);
  available = true;
  const first = await claim(f, h);
  available = false;
  const owner = await h.browser("/incoming/prepare", prepareBody(f));
  assert.equal(owner.status, 409);
  assert.equal(owner.json.error, "OperationPending");
  assert.equal(owner.json.operationId, first.operationId);
  const stale = await h.browser("/incoming/prepare", prepareBody(f), {
    otp: "stale",
  });
  assert.equal(stale.json.operationId, undefined);
  f.principal.userId = "someone-else";
  const stranger = await h.browser("/incoming/prepare", prepareBody(f));
  assert.equal(stranger.status, 409);
  assert.equal(stranger.json.error, "PdsLifecycleIneligible");
  assert.equal(stranger.json.operationId, undefined);
});

test("a placement race keeps the earlier unclaimed offer and returns a stable refusal", async (t) => {
  const placement = {
    async offer() {
      return {
        id: "pds1",
        url: "https://destination.example.test",
        revision: 1,
        stagedIncomingMigration: false,
      };
    },
  };
  const f = await fixture(t, "modern", "", "", { placement });
  const h = await incomingHttp(t, f);
  const first = await h.browser("/incoming/prepare", prepareBody(f));
  assert.equal(first.status, 200);
  const create = f.arrivals.createArrival;
  f.arrivals.createArrival = async () => {
    throw new Error("PdsLifecycleIneligible");
  };
  const refused = await h.browser("/incoming/prepare", prepareBody(f));
  f.arrivals.createArrival = create;
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, "PdsLifecycleIneligible");
  assert.equal(
    (await f.arrivals.readArrival(first.json.operationId, f.principal.userId))
      .operationId,
    first.json.operationId,
  );
});

test("a published incoming offer cannot be claimed after its host changed or became unavailable", async (t) => {
  let revision = 1;
  let url = "https://destination.example.test";
  let staged = false;
  let available = true;
  const placement = {
    async offer() {
      if (!available) throw new Error("PdsLifecycleIneligible");
      return { id: "pds1", url, revision, stagedIncomingMigration: staged };
    },
    async reserve() {
      if (!available) throw new Error("PdsLifecycleIneligible");
      return { revision, public_target: url };
    },
    async resolve() {
      return { revision, url, stagedIncomingMigration: staged };
    },
  };
  const f = await fixture(t, "modern", "", "", { placement });
  const h = await incomingHttp(t, f);
  const prepared = (await h.browser("/incoming/prepare", prepareBody(f))).json;
  const operation = await plc.signOperation(prepared.handoff, f.source);
  const attempt = async () =>
    f.composed.admitIncoming(f.request, {
      operationId: prepared.operationId,
      method: incomingHandoffMethod,
      body: { operation },
      presentation: await f.credential(),
      arrivalCode: prepared.arrivalCode,
    });
  const unclaimed = async () => {
    assert.equal(
      (await f.arrivals.readArrival(prepared.operationId, f.principal.userId))
        .claimOperationId,
      null,
    );
    assert.equal(f.publicationAttempts.length, 0);
  };
  // Same revision, host unavailable: temporarily ineligible.
  available = false;
  await assert.rejects(attempt(), {
    code: "PdsLifecycleIneligible",
    status: 409,
    message:
      "The saved destination cannot accept this arrival. Keep the original offer and try again later.",
  });
  await unclaimed();
  // Another revision is active: the destination's configuration changed.
  available = true;
  revision = 2;
  await assert.rejects(attempt(), {
    code: "ArrivalDestinationChanged",
    status: 409,
  });
  await unclaimed();
  // The same revision number cannot hide a different endpoint or mode.
  revision = 1;
  url = "https://other.example.test";
  await assert.rejects(attempt(), { code: "ArrivalDestinationChanged" });
  url = "https://destination.example.test";
  staged = true;
  await assert.rejects(attempt(), { code: "ArrivalDestinationChanged" });
  await unclaimed();
  // A different revision whose host is also unavailable is still a change.
  staged = false;
  revision = 2;
  available = false;
  await assert.rejects(attempt(), { code: "ArrivalDestinationChanged" });
  await unclaimed();
});

test("a changed destination refused by the JSON route carries its stable code", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  f.composed.reconcileArrival = async () => {
    throw new DomainError(
      "ArrivalDestinationChanged",
      409,
      "The destination's configuration changed after this arrival was prepared. Prepare the arrival again.",
    );
  };
  const refused = await h.browser("/incoming/resume", {
    operationId: "arrival",
    otp: undefined,
  });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json, {
    error: "ArrivalDestinationChanged",
    message:
      "The destination's configuration changed after this arrival was prepared. Prepare the arrival again.",
  });
});

test("a saved destination that no longer matches the host is refused before a new PLC dispatch marker", async (t) => {
  const f = await fixture(t);
  const prepared = await f.prepare();
  const operation = await plc.signOperation(prepared.handoff, f.source);
  // Host revisions are immutable; a drifted saved contract is the registry
  // form of a changed destination.
  await query(
    f.db,
    "UPDATE arrivals SET endpoint = 'https://changed.example.test/' WHERE operation_id = ?",
    [prepared.operationId],
    "run",
  );
  // The saved-offer check precedes the claim, so nothing is recorded at all.
  await assert.rejects(
    f.composed.admitIncoming(f.request, {
      operationId: prepared.operationId,
      method: incomingHandoffMethod,
      body: { operation },
      presentation: await f.credential(),
      arrivalCode: prepared.arrivalCode,
    }),
    { code: "ArrivalDestinationChanged", status: 409 },
  );
  assert.equal(f.publicationAttempts.length, 0);
  assert.equal((await f.db.read("external_operation_attempts")).length, 0);
  assert.equal((await f.db.read("arrival_signed_operations")).length, 0);
  assert.equal(
    (await f.arrivals.readArrival(prepared.operationId, f.principal.userId))
      .claimOperationId,
    null,
  );
});

test("changed static destination after key allocation writes no creation marker", async (t) => {
  const { createInvites } =
    await import("../../../dist/src/features/account-registration/invites.mjs");
  const { incomingCreationMethod } =
    await import("../../../dist/src/features/external-migration/incoming-authorization.js");
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const prepared = await claim(f, h);
  const invites = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null },
  });
  const { code } = await invites.createInviteCode({ useCount: 1 });
  const existingFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const response = await existingFetch(url, options);
    if (new URL(url).pathname.endsWith("reserveSigningKey"))
      // Host revisions are immutable; drift the saved contract instead of the
      // configured host list.
      await query(
        f.db,
        "UPDATE arrivals SET endpoint = 'https://changed.example.test/'",
        [],
        "run",
      );
    return response;
  };
  const response = await h.tool("/xrpc/com.atproto.server.createAccount", {
    code: prepared.arrivalCode,
    jwt: await f.credential(incomingCreationMethod),
    json: { handle: "destination.example.test", inviteCode: code },
  });
  assert.equal(response.status, 409);
  assert.equal(f.reservations(), 1);
  assert.equal(f.backendState.creates, 0);
  const attempts = await f.db.read("external_operation_attempts");
  assert.ok(
    attempts.some((attempt) => attempt.step === "incoming-reservation"),
  );
  assert.equal(
    attempts.some((attempt) => attempt.step === "incoming-creation"),
    false,
  );
});

test("the status page shows the notice while a handoff receipt is open and drops it once resolved", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const notice = "A saved server request is unresolved";
  const page = async (operationId) =>
    (
      await h.call(`/incoming?operationId=${encodeURIComponent(operationId)}`, {
        method: "GET",
      })
    ).text;
  f.setPublicationMode("lost-applied");
  await assert.rejects(claim(f, h));
  const { operation_id: operationId } = (
    await query(f.db, "SELECT operation_id FROM arrivals")
  )[0];
  assert.equal((await page(operationId)).includes(notice), true);
  const attempt = await f.ownership.pendingExternal(`arrival:${f.did}`);
  await f.store.approveRecovery({
    operationId: attempt.operationId,
    externalAttemptId: attempt.id,
    executionAttemptId: attempt.executionAttemptId,
    target: attempt.target,
    dispatcherIsolationReference: "test-dispatcher-stopped",
    upstreamDrainReference: "test-directory-drained",
    action: "retry-if-safe",
  });
  assert.equal((await page(operationId)).includes(notice), true);
  f.setPublicationMode("normal");
  const resumed = await h.browser("/incoming/resume", {
    operationId,
    otp: undefined,
  });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal((await page(operationId)).includes(notice), false);
});

test("a normally published handoff never shows the notice", async (t) => {
  const f = await fixture(t);
  const h = await incomingHttp(t, f);
  const prepared = await claim(f, h);
  const page = await h.call(`/incoming?operationId=${prepared.operationId}`, {
    method: "GET",
  });
  assert.equal(
    page.text.includes("A saved server request is unresolved"),
    false,
  );
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fakeExchanges } from "./outgoing-moover-fake-exchanges.mjs";
import { forkOrigin } from "./outgoing-moover-gate.mjs";
import { directoryOrigin } from "./outgoing-moover-fork-surface.mjs";
import {
  classifyRequest,
  createTrafficRecorder,
  evaluateSpacesAdmission,
  requestKinds,
  spacesAdmissionRules,
} from "./outgoing-moover-traffic.mjs";

const did = "did:plc:abcdefghijklmnopqrstuvwx";
const runtime = {
  issuer: "https://entryway.atmosbox.internal",
  // Deliberately not the first destination: the origin comes from the DID
  // document, so no test may assume a fixed one.
  managed: "https://pds2.atmosbox.internal",
  target: "https://pds3.atmosbox.internal",
  plc: "https://plc.atmosbox.internal",
  did,
  handle: "fixture.pds2.atmosbox.internal",
};
const identity = { did, handle: runtime.handle };
const spaceMethod = "/xrpc/com.atproto.space.authorizeSpaceSync";

const proof = { dpop: "synthetic-proof" };
const challenge = {
  status: 400,
  body: '{"error":"use_dpop_nonce","error_description":"nonce required"}',
  headers: { "dpop-nonce": "synthetic-nonce" },
};

const record = (exchanges, options) => {
  const recorder = createTrafficRecorder(runtime, options);
  exchanges.connect(recorder);
  return recorder;
};

test("every request kind is reachable and classified once from the surface and runtime origins", () => {
  const cases = [
    ["GET", `${forkOrigin}/moover`, "fork", "read"],
    [
      "GET",
      "https://storage.ko-fi.com/cdn/kofi1.png",
      "foreign",
      "foreign-tolerated",
    ],
    [
      "GET",
      `${directoryOrigin}/xrpc/com.pdsmoover.pds.searchPds?q=a`,
      "foreign",
      "foreign-tolerated",
    ],
    [
      "POST",
      "https://storage.ko-fi.com/cdn/kofi1.png",
      "foreign",
      "foreign-unlisted",
    ],
    ["GET", "https://example.com/", "foreign", "foreign-unlisted"],
    [
      "GET",
      `${directoryOrigin}/xrpc/com.pdsmoover.backup.describeServer`,
      "foreign",
      "foreign-unlisted",
    ],
    [
      "GET",
      `${runtime.plc}/${encodeURIComponent(did)}`,
      "plc",
      "plc-document-read",
    ],
    ["GET", `${runtime.plc}/${did}`, "plc", "plc-other"],
    [
      "GET",
      `${runtime.plc}/${encodeURIComponent(did)}/log/audit`,
      "plc",
      "plc-other",
    ],
    ["POST", `${runtime.plc}/${encodeURIComponent(did)}`, "plc", "plc-other"],
    [
      "POST",
      `${runtime.managed}${spaceMethod}`,
      "managed",
      "space-managed-post",
    ],
    [
      "GET",
      `${runtime.managed}/xrpc/com.atproto.space.listSpaces?limit=1`,
      "managed",
      "space-managed-read",
    ],
    [
      "GET",
      `${runtime.managed}/xrpc/com.atproto.space.listSpaces?limit=100`,
      "managed",
      "space-managed-list",
    ],
    [
      "GET",
      `${runtime.managed}/xrpc/com.atproto.space.listSpaces?limit=100&cursor=x`,
      "managed",
      "space-managed-read",
    ],
    ["POST", `${runtime.target}${spaceMethod}`, "target", "space-target-post"],
    [
      "GET",
      `${runtime.managed}/xrpc/com.atproto.space.exportSpaceMeta?space=at:space/did:plc:x/t/k`,
      "managed",
      "space-managed-export-meta",
    ],
    [
      "POST",
      `${runtime.target}/xrpc/com.atproto.space.importSpaceMeta`,
      "target",
      "space-target-import-meta",
    ],
    [
      "GET",
      `${runtime.managed}/xrpc/com.atproto.space.getRepo?space=at:space/did:plc:x/t/k&repo=${did}`,
      "managed",
      "space-managed-get-repo",
    ],
    [
      "POST",
      `${runtime.target}/xrpc/com.atproto.space.importRepo`,
      "target",
      "space-target-import-repo",
    ],
    [
      "GET",
      `${runtime.managed}/xrpc/com.atproto.space.listBlobs?space=at:space/did:plc:x/t/k&repo=${did}&limit=100`,
      "managed",
      "space-managed-list-blobs",
    ],
    [
      "GET",
      `${runtime.managed}/xrpc/com.atproto.space.getBlob?space=at:space/did:plc:x/t/k&repo=${did}&cid=bafy`,
      "managed",
      "space-managed-get-blob",
    ],
    [
      "POST",
      `${runtime.issuer}${spaceMethod}`,
      "issuer",
      "move-write-candidate",
    ],
    [
      "GET",
      `${runtime.target}/xrpc/com.atproto.space.listSpaces?limit=1`,
      "target",
      "xrpc-unlisted",
    ],
    [
      "GET",
      `${runtime.managed}/xrpc/com.atproto.server.getSession`,
      "managed",
      "xrpc-read",
    ],
    [
      "GET",
      `${runtime.target}/xrpc/com.atproto.repo.describeRepo?repo=x`,
      "target",
      "xrpc-read",
    ],
    [
      "GET",
      `${runtime.managed}/xrpc/com.atproto.repo.describeRepo?repo=x`,
      "managed",
      "xrpc-unlisted",
    ],
    [
      "GET",
      `${runtime.issuer}/xrpc/com.atproto.identity.resolveHandle?handle=a`,
      "issuer",
      "xrpc-read",
    ],
    [
      "POST",
      `${runtime.managed}/xrpc/com.atproto.repo.createRecord`,
      "managed",
      "move-write-candidate",
    ],
    ["POST", `${runtime.issuer}/oauth/par`, "issuer", "issuer-write"],
    ["POST", `${runtime.issuer}/oauth/token`, "issuer", "issuer-write"],
    ["POST", `${runtime.issuer}/auth/other`, "issuer", "write-unexpected"],
    ["POST", `${runtime.managed}/oauth/par`, "managed", "write-unexpected"],
    ["POST", `${forkOrigin}/moover`, "fork", "write-unexpected"],
    [
      "GET",
      `${runtime.issuer}/.well-known/oauth-authorization-server`,
      "issuer",
      "metadata-read",
    ],
    [
      "GET",
      `${runtime.managed}/.well-known/oauth-protected-resource`,
      "managed",
      "metadata-read",
    ],
    [
      "GET",
      `${runtime.target}/.well-known/oauth-protected-resource`,
      "target",
      "read",
    ],
  ];
  const seen = new Set();
  for (const [method, url, role, kind] of cases) {
    assert.deepEqual(
      classifyRequest({ method, url }, runtime),
      { role, kind },
      `${method} ${url}`,
    );
    seen.add(kind);
  }
  assert.deepEqual([...seen].sort(), [...requestKinds].sort());
});

test("the runtime must name five distinct sandbox origins and a fixture DID", () => {
  assert.throws(
    () => createTrafficRecorder({ ...runtime, managed: runtime.target }),
    /distinct origins/,
  );
  assert.throws(
    () => createTrafficRecorder({ ...runtime, did: "did:web:x" }),
    /did not match/,
  );
  assert.throws(
    () => createTrafficRecorder({ ...runtime, plc: `${runtime.plc}/` }),
    /bare origin/,
  );
});

test("a rejection is classified on arrival and survives the sign-in navigations", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  const par = `${runtime.issuer}/oauth/par`;
  exchanges.emitResponse(
    exchanges.emitRequest(par, "POST", "", proof),
    challenge,
  );
  exchanges.emitResponse(exchanges.emitRequest(par, "POST", "", proof), {
    status: 201,
  });
  // signInRedirect leaves the fork document, then consent redirects back.
  exchanges.navigate();
  exchanges.navigate();
  const records = await recorder.snapshot();
  assert.equal(
    exchanges.lateBodyReads,
    0,
    "no body was read after its document",
  );
  assert.deepEqual(records[0].facts, {
    status: 400,
    proof: true,
    authorization: false,
    rejection: {
      status: 400,
      nonce: true,
      wwwAuthenticate: null,
      error: "use_dpop_nonce",
      bodyRead: true,
    },
  });
  assert.deepEqual(records[1].facts, {
    status: 201,
    proof: true,
    authorization: false,
  });
});

test("an unreadable body is unread, and a pending read stays within the budget", async () => {
  const par = `${runtime.issuer}/oauth/par`;
  const exchanges = fakeExchanges();
  const recorder = record(exchanges, { rejectionReadBudgetMs: 20 });
  exchanges.emitResponse(exchanges.emitRequest(par, "POST", "", proof), {
    ...challenge,
    unreadable: true,
  });
  exchanges.emitResponse(exchanges.emitRequest(par, "POST", "", proof), {
    ...challenge,
    pending: true,
  });
  const [unreadable, pending] = await recorder.snapshot();
  assert.deepEqual(unreadable.facts.rejection, {
    status: 400,
    nonce: true,
    wwwAuthenticate: null,
    error: undefined,
    bodyRead: false,
  });
  // The budget expired: every fact of that response is unread.
  assert.deepEqual(pending.facts, {
    status: 400,
    proof: null,
    authorization: null,
    rejection: {
      status: 400,
      nonce: false,
      wwwAuthenticate: null,
      error: undefined,
      bodyRead: false,
    },
  });
});

test("rejection facts keep the missing nonce, the challenge header and an unparsable body apart", async () => {
  const sessionUrl = `${runtime.managed}/xrpc/com.atproto.server.getSession`;
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  exchanges.emitResponse(exchanges.emitRequest(sessionUrl, "GET", "", proof), {
    status: 401,
    unreadable: true,
    headers: {
      "dpop-nonce": "n",
      "www-authenticate": 'DPoP error="use_dpop_nonce"',
    },
  });
  exchanges.emitResponse(exchanges.emitRequest(sessionUrl, "GET", "", proof), {
    status: 401,
    body: "not json",
    headers: { "dpop-nonce": "n" },
  });
  exchanges.emitResponse(exchanges.emitRequest(sessionUrl, "GET", "", proof), {
    status: 400,
    body: '{"error":"invalid_request"}',
  });
  const [header, notJson, noNonce] = await recorder.snapshot();
  assert.deepEqual(header.facts.rejection, {
    status: 401,
    nonce: true,
    wwwAuthenticate: 'DPoP error="use_dpop_nonce"',
    error: undefined,
    bodyRead: false,
  });
  assert.deepEqual(notJson.facts.rejection, {
    status: 401,
    nonce: true,
    wwwAuthenticate: null,
    error: undefined,
    bodyRead: true,
  });
  assert.deepEqual(noNonce.facts.rejection, {
    status: 400,
    nonce: false,
    wwwAuthenticate: null,
    error: "invalid_request",
    bodyRead: true,
  });
});

test("grant type and subject, and the session identity, are complete although the document is gone", async () => {
  const token = `${runtime.issuer}/oauth/token`;
  const sessionUrl = `${runtime.managed}/xrpc/com.atproto.server.getSession`;
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  const code = exchanges.emitRequest(
    token,
    "POST",
    "grant_type=authorization_code&code=z",
    proof,
  );
  exchanges.emitResponse(code, {
    body: JSON.stringify({
      sub: did,
      access_token: "secret",
      scope: "atproto space:*?authority=*&action=read_self",
    }),
  });
  const refresh = exchanges.emitRequest(
    token,
    "POST",
    "grant_type=refresh_token&refresh_token=z",
    proof,
  );
  exchanges.emitResponse(refresh, {
    body: JSON.stringify({ sub: "did:plc:other" }),
  });
  const bare = exchanges.emitRequest(
    token,
    "POST",
    "grant_type=refresh_token",
    {},
  );
  exchanges.emitResponse(bare, { body: "{}" });
  const session = exchanges.emitRequest(sessionUrl, "GET", "", proof);
  exchanges.emitResponse(session, { body: JSON.stringify(identity) });
  const nameless = exchanges.emitRequest(sessionUrl, "GET", "", proof);
  exchanges.emitResponse(nameless, { body: JSON.stringify({ did }) });
  exchanges.navigate();
  const records = await recorder.snapshot();
  assert.equal(exchanges.lateBodyReads, 0);
  assert.deepEqual(
    records.map(({ grantType, facts }) => [
      grantType,
      facts.tokenSub,
      facts.proof,
      facts.spacesGranted,
    ]),
    [
      ["authorization_code", did, true, true],
      ["refresh_token", "did:plc:other", true, false],
      ["refresh_token", null, false, false],
      [undefined, undefined, true, undefined],
      [undefined, undefined, true, undefined],
    ],
  );
  assert.deepEqual(records[3].facts.session, identity);
  assert.equal(records[4].facts.session, null);
  // Nothing secret is kept.
  assert.ok(!JSON.stringify(records).includes("secret"));
});

test("a header read that fails is unread, not absent", async () => {
  const url = `${runtime.target}${spaceMethod}`;
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  const absent = exchanges.emitRequest(url, "POST", "{}", {});
  exchanges.emitResponse(absent, {
    status: 400,
    body: '{"error":"InvalidRequest"}',
  });
  const broken = exchanges.emitRequest(url, "POST", "{}", {});
  broken.headerValue = async () => {
    throw new Error("no raw headers");
  };
  exchanges.emitResponse(broken, {
    status: 400,
    body: '{"error":"InvalidRequest"}',
  });
  const [first, second] = await recorder.snapshot();
  assert.deepEqual(
    [first.facts.proof, first.facts.authorization],
    [false, false],
  );
  assert.deepEqual(
    [second.facts.proof, second.facts.authorization],
    [null, null],
  );
});

test("Space requests keep exactly the facts the admission legs need", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  const post = (origin, body, headers) =>
    exchanges.emitRequest(`${origin}${spaceMethod}`, "POST", body, headers);
  const managedOk = post(runtime.managed, "{}", proof);
  exchanges.emitResponse(managedOk, {
    status: 400,
    body: '{"error":"InvalidRequest"}',
  });
  const read = (query) =>
    exchanges.emitRequest(
      `${runtime.managed}/xrpc/com.atproto.space.listSpaces${query}`,
      "GET",
      "",
      proof,
    );
  const readOk = read("?limit=1");
  exchanges.emitResponse(readOk, {
    status: 403,
    body: '{"error":"ScopeMissingError"}',
  });
  exchanges.emitResponse(read("?limit=0"), { status: 200 });
  exchanges.emitResponse(read("?limit=1&x=1"), { status: 403 });
  exchanges.emitResponse(read(""), { status: 403 });
  const wrongBody = post(runtime.managed, '{"space":"x"}', proof);
  exchanges.emitResponse(wrongBody, { status: 400 });
  const targetOk = post(runtime.target, "{}", {});
  exchanges.emitResponse(targetOk, {
    status: 400,
    body: '{"error":"InvalidRequest"}',
  });
  // Issued with credentials and never answered.
  post(runtime.target, "{}", { authorization: "DPoP token", dpop: "p" });
  post(runtime.managed, "{}", proof);
  const records = await recorder.snapshot();
  const view = records.map((entry) => [
    entry.kind,
    entry.bodyMatches,
    entry.queryMatches,
    entry.facts?.status ?? null,
  ]);
  assert.deepEqual(view, [
    ["space-managed-post", true, undefined, 400],
    ["space-managed-read", undefined, true, 403],
    ["space-managed-read", undefined, false, 200],
    ["space-managed-read", undefined, false, 403],
    ["space-managed-read", undefined, false, 403],
    ["space-managed-post", false, undefined, 400],
    ["space-target-post", true, undefined, 400],
    ["space-target-post", true, undefined, null],
    ["space-managed-post", true, undefined, null],
  ]);
  assert.equal(records[6].facts.rejection.error, "InvalidRequest");
  assert.deepEqual(
    [records[6].facts.proof, records[6].facts.authorization],
    [false, false],
  );
  // Arrival order: the read was answered after its post, and the sequence
  // numbers are strictly increasing across requests and responses.
  assert.ok(records[0].answeredSeq < records[1].seq);
  const sequence = records.flatMap(({ seq, answeredSeq }) =>
    answeredSeq === null ? [seq] : [seq, answeredSeq],
  );
  assert.equal(new Set(sequence).size, sequence.length);
  assert.equal(records[7].answeredSeq, null);
});

test("a handle read keeps one boolean: whether it asked for the fixture handle, never the query", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  const resolve = (query, method = "GET") =>
    exchanges.emitRequest(
      `https://resolver.example/xrpc/com.atproto.identity.resolveHandle${query}`,
      method,
    );
  resolve(`?handle=${runtime.handle}`);
  resolve("?handle=other.example");
  resolve("");
  resolve(`?handle=${runtime.handle}`, "POST");
  const records = await recorder.snapshot();
  assert.deepEqual(
    records.map((entry) => entry.handleMatches),
    [true, false, false, undefined],
  );
  assert.ok(!JSON.stringify(records).includes("other.example"));
});

test("a session fact needs a GET: an OPTIONS 200 with an identity body sets none", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  exchanges.emitRequest(
    `${forkOrigin}/moover`,
    "GET",
    "",
    {},
    {
      navigation: true,
    },
  );
  exchanges.emitResponse(
    exchanges.emitRequest(
      `${runtime.managed}/xrpc/com.atproto.server.getSession`,
      "OPTIONS",
      "",
      proof,
    ),
    { status: 200, body: JSON.stringify(identity) },
  );
  exchanges.emitResponse(
    exchanges.emitRequest(
      `${runtime.managed}${spaceMethod}`,
      "POST",
      "{}",
      proof,
    ),
    { status: 400, body: '{"error":"InvalidRequest"}' },
  );
  const records = await recorder.snapshot();
  assert.equal(records[1].facts.session, undefined);
  assert.equal(
    evaluateSpacesAdmission(records, recorder.destinationMarks()).rule,
    "space-without-session",
  );
});

test("a snapshot waits for a capture that starts while it waits", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges, { rejectionReadBudgetMs: 50 });
  const url = `${runtime.managed}/xrpc/com.atproto.server.getSession`;
  // The first capture stays pending until its read budget expires.
  exchanges.emitResponse(exchanges.emitRequest(url, "GET", "", proof), {
    status: 401,
    pending: true,
  });
  const snapshot = recorder.snapshot();
  // A second response arrives during that wait and reads its body late: it
  // is answered at 30 ms and read at 70 ms, after the first budget (50 ms).
  const request = exchanges.emitRequest(url, "GET", "", proof);
  await new Promise((resolve) => setTimeout(resolve, 30));
  recorder.onResponse({
    url: () => url,
    request: () => request,
    status: () => 401,
    headerValue: async () => null,
    text: () =>
      new Promise((resolve) =>
        setTimeout(() => resolve('{"error":"use_dpop_nonce"}'), 40),
      ),
  });
  const records = await snapshot;
  assert.equal(records[1].facts?.rejection?.error, "use_dpop_nonce");
  assert.notEqual(records[0].facts, null);
});

test("a credentialed Space post is visible as credentialed", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  exchanges.emitResponse(
    exchanges.emitRequest(`${runtime.target}${spaceMethod}`, "POST", "{}", {
      authorization: "DPoP t",
      dpop: "p",
    }),
    { status: 400, body: '{"error":"InvalidRequest"}' },
  );
  const [only] = await recorder.snapshot();
  assert.deepEqual([only.facts.proof, only.facts.authorization], [true, true]);
});

test("foreign attempts are recorded when issued and keep only a status when answered", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  exchanges.emitRequest("https://storage.ko-fi.com/cdn/kofi1.png");
  const answered = exchanges.emitRequest("https://example.com/x", "POST");
  exchanges.emitResponse(answered, { status: 204 });
  exchanges.emitRequest("data:text/plain,x");
  exchanges.emitRequest("blob:https://example.com/id");
  const records = await recorder.snapshot();
  assert.deepEqual(
    records.map(({ kind, facts }) => [kind, facts]),
    [
      ["foreign-tolerated", null],
      ["foreign-unlisted", { status: 204 }],
    ],
  );
});

test("document loads are main-frame navigations to any origin", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  exchanges.emitRequest(
    `${forkOrigin}/moover`,
    "GET",
    "",
    {},
    { navigation: true },
  );
  exchanges.emitRequest(
    `${forkOrigin}/frame`,
    "GET",
    "",
    {},
    { navigation: true, subframe: true },
  );
  exchanges.emitRequest(`${forkOrigin}/asset.js`);
  const records = await recorder.snapshot();
  assert.deepEqual(
    records.map(({ navigation }) => navigation),
    [true, false, false],
  );
});

test("a snapshot is plain, frozen data and carries no request or response object", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  exchanges.emitResponse(exchanges.emitRequest(`${forkOrigin}/moover`), {
    status: 200,
  });
  const records = await recorder.snapshot();
  assert.ok(Object.isFrozen(records) && Object.isFrozen(records[0]));
  assert.ok(Object.isFrozen(records[0].facts));
  assert.deepEqual(JSON.parse(JSON.stringify(records)), records);
  assert.throws(() => {
    records[0].kind = "xrpc-read";
  }, TypeError);
});

test("bodies and headers are read only inside the arrival handler, and nothing else touches a response body", () => {
  const source = readFileSync(
    new URL("./outgoing-moover-traffic.mjs", import.meta.url),
    "utf8",
  );
  const begin = source.indexOf("// BEGIN arrival");
  const end = source.indexOf("// END arrival");
  assert.ok(begin > 0 && end > begin);
  const outside = source.slice(0, begin) + source.slice(end);
  for (const read of [
    ".text(",
    ".json(",
    ".body(",
    ".headerValue(",
    ".allHeaders(",
    ".headersArray(",
    ".headers(",
  ])
    assert.ok(!outside.includes(read), `${read} is read outside arrival`);
  const inside = source.slice(begin, end);
  assert.ok(inside.includes("response.text()"));
});

// Spaces admission. A scenario is a list of steps replayed through a recorder
// as one fork document load after another.
const listSpaces = "/xrpc/com.atproto.space.listSpaces";
const noSpaces = '{"spaces":[]}';
const sourceSession = { ...proof, authorization: "DPoP source-token" };
const sessionBody = JSON.stringify(identity);

async function replay(build) {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  const api = {
    load() {
      exchanges.emitRequest(
        `${forkOrigin}/moover`,
        "GET",
        "",
        {},
        {
          navigation: true,
        },
      );
    },
    session() {
      exchanges.emitResponse(
        exchanges.emitRequest(
          `${runtime.managed}/xrpc/com.atproto.server.getSession`,
          "GET",
          "",
          proof,
        ),
        { status: 200, body: sessionBody },
      );
    },
    managedPost(options = {}) {
      exchanges.emitResponse(
        exchanges.emitRequest(
          `${runtime.managed}${spaceMethod}`,
          "POST",
          options.body ?? "{}",
          proof,
        ),
        { status: options.status ?? 400, body: '{"error":"InvalidRequest"}' },
      );
    },
    managedRead({
      query = "?limit=1",
      status = 200,
      nonce = false,
      discarded = false,
      headers = sourceSession,
      body = noSpaces,
    } = {}) {
      exchanges.emitResponse(
        exchanges.emitRequest(
          `${runtime.managed}${listSpaces}${query}`,
          "GET",
          "",
          headers,
        ),
        nonce
          ? {
              status: 401,
              body: '{"error":"use_dpop_nonce"}',
              unreadable: discarded,
              headers: {
                "dpop-nonce": "n",
                ...(discarded && {
                  "www-authenticate": 'DPoP error="use_dpop_nonce"',
                }),
              },
            }
          : { status, body },
      );
    },
    // Two reads in flight at once: the 200 is not the retry of the 401.
    overlappingReads() {
      const read = () =>
        exchanges.emitRequest(
          `${runtime.managed}${listSpaces}?limit=1`,
          "GET",
          "",
          sourceSession,
        );
      const first = read();
      const second = read();
      exchanges.emitResponse(first, {
        status: 401,
        body: '{"error":"use_dpop_nonce"}',
        headers: { "dpop-nonce": "n" },
      });
      exchanges.emitResponse(second, { status: 200, body: noSpaces });
    },
    chooseDestination: () => recorder.markDestinationChosen(),
    targetPost({
      headers = {},
      status = 400,
      error = "InvalidRequest",
      body = "{}",
      answered = true,
    } = {}) {
      const request = exchanges.emitRequest(
        `${runtime.target}${spaceMethod}`,
        "POST",
        body,
        headers,
      );
      if (answered)
        exchanges.emitResponse(request, {
          status,
          body: JSON.stringify({ error }),
        });
    },
    raw: (url, method = "POST") =>
      exchanges.emitResponse(exchanges.emitRequest(url, method, "{}"), {
        status: 400,
      }),
  };
  build(api);
  return evaluateSpacesAdmission(
    await recorder.snapshot(),
    recorder.destinationMarks(),
  );
}

// One conforming load: session, probe, read.
const goodLoad = (api) => {
  api.load();
  api.session();
  api.managedPost();
  api.managedRead();
};

test("a Spaces read may follow a challenge whose body the fork discarded", async () => {
  const verdict = await replay((api) => {
    api.load();
    api.session();
    api.managedPost();
    api.managedRead({ nonce: true, discarded: true });
    api.managedRead();
  });
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.counts.managedReads, 1);
});

test("three loads with a session pass with counts 3/3/1", async () => {
  const verdict = await replay((api) => {
    goodLoad(api);
    api.load();
    api.session();
    api.chooseDestination();
    api.targetPost();
    api.managedPost();
    api.managedRead({ nonce: true });
    api.managedRead();
    goodLoad(api);
  });
  assert.deepEqual(verdict, {
    ok: true,
    counts: {
      loadsWithSession: 3,
      managedPosts: 3,
      managedReads: 3,
      targetPosts: 1,
    },
  });
});

const failing = [
  [
    "two overlapping reads, the challenge not answered before the second was sent",
    "space-managed-read-answer",
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.overlappingReads();
    },
  ],
  [
    "two posts in one load",
    "space-managed-post-repeated",
    (api) => {
      goodLoad(api);
      api.managedPost();
    },
  ],
  [
    "a read before its post",
    "space-managed-read-before-post",
    (api) => {
      api.load();
      api.session();
      api.managedRead();
      api.managedPost();
    },
  ],
  [
    "a read with no post in its load",
    "space-managed-read-before-post",
    (api) => {
      api.load();
      api.session();
      api.managedRead();
    },
  ],
  [
    "limit=0",
    "space-managed-read-query",
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead({ query: "?limit=0" });
    },
  ],
  [
    "a read refused for its missing permission",
    "space-managed-read-answer",
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead({ status: 403 });
    },
  ],
  ...[
    ["no credentials", {}],
    ["no DPoP proof", { authorization: "DPoP source-token" }],
    ["no Authorization header", proof],
  ].map(([label, headers]) => [
    `an answered read with ${label}`,
    "space-managed-read-credentials",
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead({ headers });
    },
  ]),
  [
    "a read that lists a Space",
    "space-managed-read-answer",
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead({ body: '{"spaces":[{"space":"at:space/x"}]}' });
    },
  ],
  [
    "a lone nonce challenge",
    "space-managed-read-answer",
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead({ nonce: true });
    },
  ],
  [
    "two logical reads in one load",
    "space-managed-read-repeated",
    (api) => {
      goodLoad(api);
      api.managedRead();
    },
  ],
  [
    "a managed post with another body",
    "space-managed-post-body",
    (api) => {
      api.load();
      api.session();
      api.managedPost({ body: '{"space":"x"}' });
    },
  ],
  [
    "a managed post answered 200",
    "space-managed-post-answer",
    (api) => {
      api.load();
      api.session();
      api.managedPost({ status: 200 });
    },
  ],
  [
    "a target post with a DPoP proof only",
    "space-target-post-credentials",
    (api) => {
      api.load();
      api.session();
      api.chooseDestination();
      api.targetPost({ headers: { dpop: "p" } });
    },
  ],
  [
    "a target post with an Authorization header only",
    "space-target-post-credentials",
    (api) => {
      api.load();
      api.session();
      api.chooseDestination();
      api.targetPost({ headers: { authorization: "DPoP t" } });
    },
  ],
  [
    "a target post with another body",
    "space-target-post-body",
    (api) => {
      api.load();
      api.session();
      api.chooseDestination();
      api.targetPost({ body: '{"space":"x"}' });
    },
  ],
  [
    "a target post that gets no response",
    "space-target-post-answer",
    (api) => {
      api.load();
      api.session();
      api.chooseDestination();
      api.targetPost({ answered: false });
    },
  ],
  [
    "a post and a read in a load with no session",
    "space-without-session",
    (api) => {
      goodLoad(api);
      api.load();
      api.managedPost();
      api.managedRead();
    },
  ],
  [
    "a target post before a destination is chosen",
    "space-target-post-before-destination",
    (api) => {
      api.load();
      api.session();
      api.targetPost();
      api.chooseDestination();
    },
  ],
  [
    "a destination chosen in an earlier load",
    "space-target-post-before-destination",
    (api) => {
      api.load();
      api.session();
      api.chooseDestination();
      api.load();
      api.session();
      api.targetPost();
    },
  ],
  [
    "a second target post",
    "space-target-post-repeated",
    (api) => {
      api.load();
      api.session();
      api.chooseDestination();
      api.targetPost();
      api.targetPost();
    },
  ],
  [
    "a target post answered with another error",
    "space-target-post-answer",
    (api) => {
      api.load();
      api.session();
      api.chooseDestination();
      api.targetPost({ error: "MethodNotImplemented" });
    },
  ],
  [
    "a target post answered 200",
    "space-target-post-answer",
    (api) => {
      api.load();
      api.session();
      api.chooseDestination();
      api.targetPost({ status: 200 });
    },
  ],
  [
    "a probe before the first fork load",
    "space-before-first-load",
    (api) => {
      api.managedPost();
      api.load();
    },
  ],
  [
    "a Space request on a fourth origin",
    "space-other-origin",
    (api) => {
      api.load();
      api.raw(`https://example.com${spaceMethod}`);
    },
  ],
  [
    "a Space request on the issuer origin",
    "space-other-origin",
    (api) => {
      api.load();
      api.raw(`${runtime.issuer}${spaceMethod}`);
    },
  ],
  [
    "another Space method on the managed origin",
    "space-other-method",
    (api) => {
      api.load();
      api.raw(`${runtime.managed}/xrpc/com.atproto.space.getSpace`, "GET");
    },
  ],
  [
    "a memberspace method on the target origin",
    "space-other-method",
    (api) => {
      api.load();
      api.raw(`${runtime.target}/xrpc/app.bsky.memberspace.list`);
    },
  ],
];

for (const [name, rule, build] of failing)
  test(`Spaces admission fails: ${name}`, async () => {
    const verdict = await replay(build);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.rule, rule);
    assert.ok(spacesAdmissionRules.includes(verdict.rule));
  });

test("a response-less Space probe is not admitted", async () => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  exchanges.emitRequest(
    `${forkOrigin}/moover`,
    "GET",
    "",
    {},
    {
      navigation: true,
    },
  );
  exchanges.emitResponse(
    exchanges.emitRequest(
      `${runtime.managed}/xrpc/com.atproto.server.getSession`,
      "GET",
      "",
      proof,
    ),
    { status: 200, body: sessionBody },
  );
  exchanges.emitRequest(
    `${runtime.managed}${spaceMethod}`,
    "POST",
    "{}",
    proof,
  );
  const verdict = evaluateSpacesAdmission(
    await recorder.snapshot(),
    recorder.destinationMarks(),
  );
  assert.deepEqual(
    [verdict.ok, verdict.rule],
    [false, "space-managed-post-answer"],
  );
});

test("D-CR-2 admits one refused destination probe inside transfer and rejects extras or non-400 answers", async () => {
  const runScenario = async (build, options = {}) => {
    const exchanges = fakeExchanges();
    const recorder = record(exchanges);
    let transferStartSeq = null;
    let transferEndSeq = null;
    const api = {
      load: () =>
        exchanges.emitRequest(
          `${forkOrigin}/moover`,
          "GET",
          "",
          {},
          { navigation: true },
        ),
      session: () =>
        exchanges.emitResponse(
          exchanges.emitRequest(
            `${runtime.managed}/xrpc/com.atproto.server.getSession`,
            "GET",
            "",
            proof,
          ),
          { status: 200, body: sessionBody },
        ),
      managedPost: () =>
        exchanges.emitResponse(
          exchanges.emitRequest(
            `${runtime.managed}${spaceMethod}`,
            "POST",
            "{}",
            proof,
          ),
          { status: 400, body: '{"error":"InvalidRequest"}' },
        ),
      managedRead: () =>
        exchanges.emitResponse(
          exchanges.emitRequest(
            `${runtime.managed}${listSpaces}?limit=1`,
            "GET",
            "",
            sourceSession,
          ),
          { status: 200, body: noSpaces },
        ),
      chooseDestination: () => recorder.markDestinationChosen(),
      startTransfer: () => {
        transferStartSeq = recorder.position();
      },
      endTransfer: () => {
        transferEndSeq = recorder.position();
      },
      // Inside the move the fork asks with the new account's session.
      targetPost: ({
        headers = transferStartSeq !== null && transferEndSeq === null
          ? { authorization: "Bearer new-account" }
          : {},
        status = 400,
        error = "InvalidRequest",
        body = "{}",
        answered = true,
      } = {}) => {
        const request = exchanges.emitRequest(
          `${runtime.target}${spaceMethod}`,
          "POST",
          body,
          headers,
        );
        if (answered)
          exchanges.emitResponse(request, {
            status,
            body: JSON.stringify({ error }),
          });
      },
      raw: (url, method = "POST") =>
        exchanges.emitResponse(exchanges.emitRequest(url, method, "{}"), {
          status: 400,
        }),
    };
    build(api);
    const snapshot = await recorder.snapshot();
    const marks = recorder.destinationMarks();
    return evaluateSpacesAdmission(snapshot, marks, {
      ...options,
      ...(options.useTransferStartSeq ? { transferStartSeq } : {}),
      ...(options.useTransferEndSeq ? { transferEndSeq } : {}),
    });
  };

  // Admitted: 1 pre-transfer probe + 1 refused in-transfer probe that uses the
  // new account's session.
  const admitted = await runScenario(
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead();
      api.chooseDestination();
      api.targetPost();
      api.startTransfer();
      api.targetPost();
    },
    { useTransferStartSeq: true },
  );
  assert.deepEqual(admitted, {
    ok: true,
    counts: {
      loadsWithSession: 1,
      managedPosts: 1,
      managedReads: 1,
      targetPosts: 2,
    },
  });

  // Admitted: 0 in-transfer probes (only the pre-transfer wizard probe).
  const zeroTransferProbe = await runScenario(
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead();
      api.chooseDestination();
      api.targetPost();
      api.startTransfer();
    },
    { useTransferStartSeq: true },
  );
  assert.equal(zeroTransferProbe.ok, true);
  assert.equal(zeroTransferProbe.counts.targetPosts, 1);

  // Refused under default A0' mode: 2nd destination probe is still rejected.
  const defaultRefused = await runScenario((api) => {
    api.load();
    api.session();
    api.managedPost();
    api.managedRead();
    api.chooseDestination();
    api.targetPost();
    api.targetPost();
  });
  assert.deepEqual(
    [defaultRefused.ok, defaultRefused.rule],
    [false, "space-target-post-repeated"],
  );

  // Refused: 2nd destination probe inside transfer (3 total).
  const secondInTransfer = await runScenario(
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead();
      api.chooseDestination();
      api.targetPost();
      api.startTransfer();
      api.targetPost();
      api.targetPost();
    },
    { useTransferStartSeq: true },
  );
  assert.deepEqual(
    [secondInTransfer.ok, secondInTransfer.rule],
    [false, "space-target-post-repeated"],
  );

  // Refused: 2nd destination probe BEFORE transfer even if 0 inside transfer.
  const secondPreTransfer = await runScenario(
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead();
      api.chooseDestination();
      api.targetPost();
      api.targetPost();
      api.startTransfer();
    },
    { useTransferStartSeq: true },
  );
  assert.deepEqual(
    [secondPreTransfer.ok, secondPreTransfer.rule],
    [false, "space-target-post-repeated"],
  );

  // Refused: non-400 (200, 401, 500), wrong 400 error, no session or the source
  // session, wrong body, unanswered, or extra Space method inside transfer.
  for (const [label, expectedRule, emit] of [
    [
      "200 status",
      "space-target-post-answer",
      (api) => api.targetPost({ status: 200 }),
    ],
    [
      "401 status",
      "space-target-post-answer",
      (api) => api.targetPost({ status: 401 }),
    ],
    [
      "400 other error",
      "space-target-post-answer",
      (api) => api.targetPost({ error: "MethodNotImplemented" }),
    ],
    [
      "response-less",
      "space-target-post-answer",
      (api) => api.targetPost({ answered: false }),
    ],
    [
      "without a session",
      "space-target-post-credentials",
      (api) => api.targetPost({ headers: {} }),
    ],
    [
      "with the source session",
      "space-target-post-credentials",
      (api) => api.targetPost({ headers: sourceSession }),
    ],
    [
      "with the source token and no proof",
      "space-target-post-credentials",
      (api) =>
        api.targetPost({ headers: { authorization: "DPoP source-token" } }),
    ],
    [
      "with the source token as a bearer token",
      "space-target-post-credentials",
      (api) =>
        api.targetPost({ headers: { authorization: "Bearer source-token" } }),
    ],
    [
      "non-empty body",
      "space-target-post-body",
      (api) => api.targetPost({ body: '{"space":"x"}' }),
    ],
    [
      "other Space method",
      "space-other-method",
      (api) =>
        api.raw(`${runtime.target}/xrpc/com.atproto.space.importSpaceMeta`),
    ],
  ]) {
    const verdict = await runScenario(
      (api) => {
        api.load();
        api.session();
        api.managedPost();
        api.managedRead();
        api.chooseDestination();
        api.targetPost();
        api.startTransfer();
        emit(api);
      },
      { useTransferStartSeq: true },
    );
    assert.deepEqual([verdict.ok, verdict.rule], [false, expectedRule], label);
  }

  // Admitted: 1 pre-transfer probe + 1 refused probe bounded inside [start, end).
  const boundedInTransfer = await runScenario(
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead();
      api.chooseDestination();
      api.targetPost();
      api.startTransfer();
      api.targetPost();
      api.endTransfer();
    },
    { useTransferStartSeq: true, useTransferEndSeq: true },
  );
  assert.equal(boundedInTransfer.ok, true);
  assert.equal(boundedInTransfer.counts.targetPosts, 2);

  // Refused: destination probe sent AFTER transferEndSeq even when 0 probes
  // occurred during the transfer window.
  const postTransferProbe = await runScenario(
    (api) => {
      api.load();
      api.session();
      api.managedPost();
      api.managedRead();
      api.chooseDestination();
      api.targetPost();
      api.startTransfer();
      api.endTransfer();
      api.targetPost();
    },
    { useTransferStartSeq: true, useTransferEndSeq: true },
  );
  assert.deepEqual(
    [postTransferProbe.ok, postTransferProbe.rule],
    [false, "space-target-post-repeated"],
  );

  assert.throws(() =>
    evaluateSpacesAdmission([], [], { transferStartSeq: "not-a-number" }),
  );
  assert.throws(() => evaluateSpacesAdmission([], [], { transferEndSeq: 10 }));
  assert.throws(() =>
    evaluateSpacesAdmission([], [], {
      transferStartSeq: 10,
      transferEndSeq: 9,
    }),
  );
});

const listSpacesPath = "/xrpc/com.atproto.space.listSpaces";
const startSpacesScenario = ({ tokenGrant, headers = proof } = {}) => {
  const exchanges = fakeExchanges();
  const recorder = record(exchanges);
  if (tokenGrant) {
    exchanges.emitResponse(
      exchanges.emitRequest(
        `${runtime.issuer}/oauth/token`,
        "POST",
        "grant_type=authorization_code&code=z",
        proof,
      ),
      { status: 200, body: JSON.stringify(tokenGrant) },
    );
  }
  exchanges.emitRequest(
    `${forkOrigin}/moover`,
    "GET",
    "",
    {},
    { navigation: true },
  );
  exchanges.emitResponse(
    exchanges.emitRequest(
      `${runtime.managed}/xrpc/com.atproto.server.getSession`,
      "GET",
      "",
      headers,
    ),
    { status: 200, body: JSON.stringify(identity) },
  );
  exchanges.emitResponse(
    exchanges.emitRequest(
      `${runtime.managed}${spaceMethod}`,
      "POST",
      "{}",
      headers,
    ),
    { status: 400, body: '{"error":"InvalidRequest"}' },
  );
  const readManaged = (
    readHeaders,
    response = { status: 200, body: '{"spaces":[]}' },
  ) =>
    exchanges.emitResponse(
      exchanges.emitRequest(
        `${runtime.managed}${listSpacesPath}?limit=1`,
        "GET",
        "",
        readHeaders,
      ),
      response,
    );
  const postTarget = (targetHeaders = {}) =>
    exchanges.emitResponse(
      exchanges.emitRequest(
        `${runtime.target}${spaceMethod}`,
        "POST",
        "{}",
        targetHeaders,
      ),
      { status: 400, body: '{"error":"InvalidRequest"}' },
    );
  return { exchanges, recorder, readManaged, postTarget };
};

test("Spaces reads require a DPoP token matching the approved source grant", async () => {
  const scope = "atproto space:*?authority=*&action=read_self";
  const approvedHeaders = {
    ...proof,
    authorization: "DPoP approved-source-token",
  };
  const run = async (readHeaders) => {
    const { recorder, readManaged } = startSpacesScenario({
      tokenGrant: { sub: did, access_token: "approved-source-token", scope },
      headers: approvedHeaders,
    });
    readManaged(readHeaders);
    const snapshot = await recorder.snapshot();
    assert.ok(!JSON.stringify(snapshot).includes("approved-source-token"));
    return evaluateSpacesAdmission(snapshot, recorder.destinationMarks());
  };

  assert.equal((await run(approvedHeaders)).ok, true);
  for (const [label, headers] of [
    ["wrong DPoP token", { ...proof, authorization: "DPoP other-account" }],
    [
      "Bearer token alongside DPoP proof",
      { ...proof, authorization: "Bearer approved-source-token" },
    ],
  ]) {
    const verdict = await run(headers);
    assert.deepEqual(
      [verdict.ok, verdict.rule],
      [false, "space-managed-read-credentials"],
      label,
    );
  }
});

test("destination credential check is independent of response timing and binds to issued destination sessions", async () => {
  const delayed = startSpacesScenario();
  // Delayed managed read finishes reading its headers/body AFTER the
  // destination probe has already resolved.
  const slowManaged = delayed.exchanges.emitRequest(
    `${runtime.managed}${listSpacesPath}?limit=1`,
    "GET",
    "",
    { ...proof, authorization: "DPoP  delayed-source-token" },
  );
  delayed.recorder.onResponse({
    url: () => `${runtime.managed}${listSpacesPath}?limit=1`,
    request: () => slowManaged,
    status: () => 200,
    headerValue: async () => null,
    text: () =>
      new Promise((resolve) => setTimeout(() => resolve('{"spaces":[]}'), 30)),
  });
  delayed.recorder.markDestinationChosen();
  delayed.postTarget();
  const transferStartSeq = delayed.recorder.position();
  // Destination probe finishes immediately carrying the source token as Bearer.
  delayed.postTarget({ authorization: "Bearer delayed-source-token" });
  const verdict = evaluateSpacesAdmission(
    await delayed.recorder.snapshot(),
    delayed.recorder.destinationMarks(),
    { transferStartSeq },
  );
  assert.deepEqual(
    [verdict.ok, verdict.rule],
    [false, "space-target-post-credentials"],
  );

  // When target createAccount issues an accessJwt, another unseen Bearer token
  // is refused even if it is not a source token.
  const bound = startSpacesScenario();
  bound.readManaged({ ...proof, authorization: "DPoP src-tok" });
  bound.recorder.markDestinationChosen();
  bound.postTarget();
  const boundStart = bound.recorder.position();
  bound.exchanges.emitResponse(
    bound.exchanges.emitRequest(
      `${runtime.target}/xrpc/com.atproto.server.createAccount`,
      "POST",
      "{}",
      {},
    ),
    { status: 200, body: JSON.stringify({ accessJwt: "dest-access-jwt" }) },
  );
  bound.postTarget({ authorization: "Bearer unrelated-token" });
  const boundVerdict = evaluateSpacesAdmission(
    await bound.recorder.snapshot(),
    bound.recorder.destinationMarks(),
    { transferStartSeq: boundStart },
  );
  assert.deepEqual(
    [boundVerdict.ok, boundVerdict.rule],
    [false, "space-target-post-credentials"],
  );
});

test("a Spaces 401 nonce challenge without DPoP-Nonce is not folded into the retry", async () => {
  const headers = { ...proof, authorization: "DPoP src-tok" };
  for (const [label, challengeResponse] of [
    [
      "body error without DPoP-Nonce",
      { status: 401, body: '{"error":"use_dpop_nonce"}' },
    ],
    [
      "WWW-Authenticate without DPoP-Nonce",
      {
        status: 401,
        body: "{}",
        headers: { "www-authenticate": 'DPoP error="use_dpop_nonce"' },
      },
    ],
  ]) {
    const scenario = startSpacesScenario();
    scenario.readManaged(headers, challengeResponse);
    scenario.readManaged(headers);
    const verdict = evaluateSpacesAdmission(
      await scenario.recorder.snapshot(),
      scenario.recorder.destinationMarks(),
    );
    assert.deepEqual(
      [verdict.ok, verdict.rule],
      [false, "space-managed-read-answer"],
      label,
    );
  }
});

test("evaluateSpacesAdmission with-spaces mode admits derived transfer traffic and fails closed on violations", async () => {
  const spaceRef = "at:space/did:plc:abcdefghijklmnopqrstuvwx/com.example/s1";
  const qSpace = `space=${encodeURIComponent(spaceRef)}`;
  const srcAuth = { ...proof, authorization: "DPoP src-tok" };
  const destAuth = { authorization: "Bearer dest-access-jwt" };
  const oneSpace = JSON.stringify({ spaces: [{ space: spaceRef }] });
  const runWithSpaces = async (mutate = {}, spacesMode = "with-spaces") => {
    const sc = startSpacesScenario({
      tokenGrant: {
        sub: did,
        access_token: "src-tok",
        scope: "atproto space:*?authority=*&action=read_self",
      },
      headers: srcAuth,
    });
    const req = (url, method, headers, status = 200, body = "{}") =>
      sc.exchanges.emitResponse(
        sc.exchanges.emitRequest(url, method, "", headers),
        { status, body },
      );
    const listBody = mutate.zeroSpaces ? '{"spaces":[]}' : oneSpace;
    sc.readManaged(srcAuth, { status: 200, body: listBody });
    sc.recorder.markDestinationChosen();
    sc.postTarget();
    if (mutate.beforeWindow)
      req(
        `${runtime.managed}/xrpc/com.atproto.space.exportSpaceMeta?${qSpace}`,
        "GET",
        srcAuth,
      );
    const transferStartSeq = sc.recorder.position();
    sc.postTarget();
    req(
      `${runtime.target}/xrpc/com.atproto.server.createAccount`,
      "POST",
      {},
      200,
      JSON.stringify({ accessJwt: "dest-access-jwt" }),
    );
    sc.postTarget(destAuth);
    req(
      `${runtime.managed}${listSpacesPath}?limit=100`,
      "GET",
      srcAuth,
      200,
      listBody,
    );
    if (mutate.outOfOrder)
      req(
        `${runtime.target}/xrpc/com.atproto.space.importSpaceMeta`,
        "POST",
        destAuth,
      );
    for (const [url, method, headers, status] of [
      [
        `${runtime.managed}/xrpc/com.atproto.space.exportSpaceMeta?${qSpace}`,
        "GET",
        srcAuth,
        mutate.badStatus ? 500 : 200,
      ],
      [
        `${runtime.target}/xrpc/com.atproto.space.importSpaceMeta`,
        "POST",
        mutate.forwardedSourceToken ? srcAuth : destAuth,
        200,
      ],
      [
        `${runtime.managed}/xrpc/com.atproto.space.getRepo?${qSpace}&repo=${did}`,
        "GET",
        srcAuth,
        200,
      ],
      [
        `${runtime.target}/xrpc/com.atproto.space.importRepo`,
        "POST",
        destAuth,
        200,
      ],
      [
        `${runtime.managed}/xrpc/com.atproto.space.listBlobs?${qSpace}&repo=${did}&limit=100`,
        "GET",
        srcAuth,
        200,
      ],
      [
        `${runtime.managed}/xrpc/com.atproto.space.getBlob?${qSpace}&repo=${did}&cid=bafy1`,
        "GET",
        srcAuth,
        200,
      ],
    ])
      req(url, method, headers, status);
    if (mutate.unlistedMethod)
      req(
        `${runtime.target}/xrpc/com.atproto.space.deleteSpace`,
        "POST",
        destAuth,
      );
    const transferEndSeq = sc.recorder.position();
    const snapshot = await sc.recorder.snapshot();
    assert.ok(!JSON.stringify(snapshot).includes(spaceRef));
    return evaluateSpacesAdmission(snapshot, sc.recorder.destinationMarks(), {
      transferStartSeq,
      transferEndSeq,
      spacesMode,
    });
  };
  const ok = await runWithSpaces();
  assert.deepEqual(
    [ok.ok, ok.counts.targetPosts, ok.counts.transferSpaceOps],
    [true, 3, 6],
  );
  const noMode = await runWithSpaces({}, "no-spaces");
  assert.deepEqual([noMode.ok, noMode.rule], [false, "space-other-method"]);
  for (const [label, mutate, expected] of [
    ["zero Spaces", { zeroSpaces: true }, "space-managed-read-answer"],
    ["outside window", { beforeWindow: true }, "space-transfer-outside-window"],
    [
      "forwarded token",
      { forwardedSourceToken: true },
      "space-transfer-credentials",
    ],
    ["wrong status", { badStatus: true }, "space-transfer-answer"],
    ["out of order", { outOfOrder: true }, "space-transfer-order"],
    ["unlisted method", { unlistedMethod: true }, "space-other-method"],
  ]) {
    const v = await runWithSpaces(mutate);
    assert.deepEqual([v.ok, v.rule], [false, expected], label);
  }
  assert.throws(() =>
    evaluateSpacesAdmission([], [], { spacesMode: "invalid-mode" }),
  );
});

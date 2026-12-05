import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { forkOrigin } from "./outgoing-moover-gate.mjs";
import { directoryOrigin } from "./outgoing-moover-fork-surface.mjs";
import {
  classifyRequest,
  recordTraffic,
  requestKinds,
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
};
const identity = { did, handle: "fixture.pds2.atmosbox.internal" };
const spaceMethod = "/xrpc/com.atproto.space.authorizeSpaceSync";

// A fake page with fake request and response objects. A response body is
// readable only while its document is alive, evaluated when the read is
// CALLED, like the browser.
function fakePage() {
  const handlers = {};
  const bodies = [];
  const page = {
    lateBodyReads: 0,
    on(name, handler) {
      (handlers[name] ??= []).push(handler);
    },
    emitRequest(
      url,
      method = "GET",
      postData = "",
      headers = {},
      { navigation = false, subframe = false } = {},
    ) {
      const request = {
        url: () => url,
        method: () => method,
        postData: () => postData || null,
        isNavigationRequest: () => navigation,
        frame: () => ({ parentFrame: () => (subframe ? {} : null) }),
        headerValue: async (name) => headers[name.toLowerCase()] ?? null,
      };
      for (const handler of handlers.request ?? []) handler(request);
      return request;
    },
    emitResponse(
      request,
      {
        status = 200,
        body = "",
        headers = {},
        unreadable = false,
        pending = false,
      } = {},
    ) {
      const state = { navigatedAway: false };
      bodies.push(state);
      const readBody = () => {
        if (pending) return new Promise(() => {});
        if (state.navigatedAway) page.lateBodyReads += 1;
        if (unreadable || state.navigatedAway)
          return Promise.reject(
            new Error("No resource with given identifier found"),
          );
        return Promise.resolve(body);
      };
      for (const handler of handlers.response ?? [])
        handler({
          url: () => request.url(),
          request: () => request,
          status: () => status,
          headerValue: async (name) => headers[name.toLowerCase()] ?? null,
          text: () => readBody(),
        });
    },
    // A cross-document main-frame navigation drops the bodies of every
    // response the previous document received. Headers stay.
    navigate() {
      for (const state of bodies) state.navigatedAway = true;
    },
  };
  return page;
}

const proof = { dpop: "synthetic-proof" };
const challenge = {
  status: 400,
  body: '{"error":"use_dpop_nonce","error_description":"nonce required"}',
  headers: { "dpop-nonce": "synthetic-nonce" },
};

const record = (page, options) => recordTraffic(page, runtime, options);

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
    ["POST", `${runtime.target}${spaceMethod}`, "target", "space-target-post"],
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
  const page = fakePage();
  assert.throws(() =>
    recordTraffic(page, { ...runtime, managed: runtime.target }),
  );
  assert.throws(() => recordTraffic(page, { ...runtime, did: "did:web:x" }));
  assert.throws(() =>
    recordTraffic(page, { ...runtime, plc: `${runtime.plc}/` }),
  );
});

test("a rejection is classified on arrival and survives the sign-in navigations", async () => {
  const page = fakePage();
  const recorder = record(page);
  const par = `${runtime.issuer}/oauth/par`;
  page.emitResponse(page.emitRequest(par, "POST", "", proof), challenge);
  page.emitResponse(page.emitRequest(par, "POST", "", proof), { status: 201 });
  // signInRedirect leaves the fork document, then consent redirects back.
  page.navigate();
  page.navigate();
  const records = await recorder.snapshot();
  assert.equal(page.lateBodyReads, 0, "no body was read after its document");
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

test("a body read that arrives after the document is gone is unread, and a pending read stays within the budget", async () => {
  const par = `${runtime.issuer}/oauth/par`;
  const page = fakePage();
  const recorder = record(page, { rejectionReadBudgetMs: 20 });
  page.emitResponse(page.emitRequest(par, "POST", "", proof), {
    ...challenge,
    unreadable: true,
  });
  page.emitResponse(page.emitRequest(par, "POST", "", proof), {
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
  const page = fakePage();
  const recorder = record(page);
  page.emitResponse(page.emitRequest(sessionUrl, "GET", "", proof), {
    status: 401,
    unreadable: true,
    headers: {
      "dpop-nonce": "n",
      "www-authenticate": 'DPoP error="use_dpop_nonce"',
    },
  });
  page.emitResponse(page.emitRequest(sessionUrl, "GET", "", proof), {
    status: 401,
    body: "not json",
    headers: { "dpop-nonce": "n" },
  });
  page.emitResponse(page.emitRequest(sessionUrl, "GET", "", proof), {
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
  const page = fakePage();
  const recorder = record(page);
  const code = page.emitRequest(
    token,
    "POST",
    "grant_type=authorization_code&code=z",
    proof,
  );
  page.emitResponse(code, {
    body: JSON.stringify({ sub: did, access_token: "secret" }),
  });
  const refresh = page.emitRequest(
    token,
    "POST",
    "grant_type=refresh_token&refresh_token=z",
    proof,
  );
  page.emitResponse(refresh, {
    body: JSON.stringify({ sub: "did:plc:other" }),
  });
  const bare = page.emitRequest(token, "POST", "grant_type=refresh_token", {});
  page.emitResponse(bare, { body: "{}" });
  const session = page.emitRequest(sessionUrl, "GET", "", proof);
  page.emitResponse(session, { body: JSON.stringify(identity) });
  const nameless = page.emitRequest(sessionUrl, "GET", "", proof);
  page.emitResponse(nameless, { body: JSON.stringify({ did }) });
  page.navigate();
  const records = await recorder.snapshot();
  assert.equal(page.lateBodyReads, 0);
  assert.deepEqual(
    records.map(({ grantType, facts }) => [
      grantType,
      facts.tokenSub,
      facts.proof,
    ]),
    [
      ["authorization_code", did, true],
      ["refresh_token", "did:plc:other", true],
      ["refresh_token", null, false],
      [undefined, undefined, true],
      [undefined, undefined, true],
    ],
  );
  assert.deepEqual(records[3].facts.session, identity);
  assert.equal(records[4].facts.session, null);
  // Nothing secret is kept.
  assert.ok(!JSON.stringify(records).includes("secret"));
});

test("a header read that fails is unread, not absent", async () => {
  const url = `${runtime.target}${spaceMethod}`;
  const page = fakePage();
  const recorder = record(page);
  const absent = page.emitRequest(url, "POST", "{}", {});
  page.emitResponse(absent, {
    status: 400,
    body: '{"error":"InvalidRequest"}',
  });
  const broken = page.emitRequest(url, "POST", "{}", {});
  broken.headerValue = async () => {
    throw new Error("no raw headers");
  };
  page.emitResponse(broken, {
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
  const page = fakePage();
  const recorder = record(page);
  const post = (origin, body, headers) =>
    page.emitRequest(`${origin}${spaceMethod}`, "POST", body, headers);
  const managedOk = post(runtime.managed, "{}", proof);
  page.emitResponse(managedOk, {
    status: 400,
    body: '{"error":"InvalidRequest"}',
  });
  const read = (query) =>
    page.emitRequest(
      `${runtime.managed}/xrpc/com.atproto.space.listSpaces${query}`,
      "GET",
      "",
      proof,
    );
  const readOk = read("?limit=1");
  page.emitResponse(readOk, {
    status: 403,
    body: '{"error":"ScopeMissingError"}',
  });
  page.emitResponse(read("?limit=0"), { status: 200 });
  page.emitResponse(read("?limit=1&x=1"), { status: 403 });
  page.emitResponse(read(""), { status: 403 });
  const wrongBody = post(runtime.managed, '{"space":"x"}', proof);
  page.emitResponse(wrongBody, { status: 400 });
  const targetOk = post(runtime.target, "{}", {});
  page.emitResponse(targetOk, {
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

test("a credentialed Space post is visible as credentialed", async () => {
  const page = fakePage();
  const recorder = record(page);
  page.emitResponse(
    page.emitRequest(`${runtime.target}${spaceMethod}`, "POST", "{}", {
      authorization: "DPoP t",
      dpop: "p",
    }),
    { status: 400, body: '{"error":"InvalidRequest"}' },
  );
  const [only] = await recorder.snapshot();
  assert.deepEqual([only.facts.proof, only.facts.authorization], [true, true]);
});

test("foreign attempts are recorded when issued and keep only a status when answered", async () => {
  const page = fakePage();
  const recorder = record(page);
  page.emitRequest("https://storage.ko-fi.com/cdn/kofi1.png");
  const answered = page.emitRequest("https://example.com/x", "POST");
  page.emitResponse(answered, { status: 204 });
  page.emitRequest("data:text/plain,x");
  page.emitRequest("blob:https://example.com/id");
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
  const page = fakePage();
  const recorder = record(page);
  page.emitRequest(`${forkOrigin}/moover`, "GET", "", {}, { navigation: true });
  page.emitRequest(
    `${forkOrigin}/frame`,
    "GET",
    "",
    {},
    { navigation: true, subframe: true },
  );
  page.emitRequest(`${forkOrigin}/asset.js`);
  const records = await recorder.snapshot();
  assert.deepEqual(
    records.map(({ navigation }) => navigation),
    [true, false, false],
  );
});

test("a snapshot is plain, frozen data and carries no page object", async () => {
  const page = fakePage();
  const recorder = record(page);
  page.emitResponse(page.emitRequest(`${forkOrigin}/moover`), { status: 200 });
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

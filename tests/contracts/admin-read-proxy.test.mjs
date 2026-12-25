import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { eq, like } from "drizzle-orm";
import { newAdminKey } from "../../dist/src/database/admin-key-digest.js";
import { commandOf } from "../../dist/src/http/admin-gateway-commands.js";
import { UcanRootSigner } from "../../dist/src/http/ucan/root-signer.js";
import { REPOSITORY_READS } from "../../dist/src/http/admin-repository-reads.js";
import { createRepositoryReader } from "../../dist/src/pds/repository-reader.js";
import { createProtocolWorld, protocol } from "../support/protocol-world.mjs";
import { newDelegate, openGrant } from "../support/ucan-client.mjs";

// The repository reads that Entryway forwards. The application, both HTTP
// connections of a read and the TLS check of the PDS are real; only the port
// of the PDS is replaced, by that of a server here that answers as each test
// tells it to.

const ADMIN = "org.hypercerts.entryway.admin.";
const [HERE, ELSEWHERE] = ["pds1", "pds2"];
const UNKNOWN = "did:plc:nobodynobodynobodynobody";
const CID = "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const TID = "3jzfcijpj2z2a";
const POST = "app.bsky.feed.post";
const GET_REPO = "com.atproto.sync.getRepo";
const MAX_BYTES = 1024 * 1024;

const NOT_YOURS = [
  403,
  {
    error: "Forbidden",
    message: "This account is not on a PDS you administer",
  },
];
const NOT_ALLOWED = [
  403,
  { error: "Forbidden", message: "This key does not allow that method" },
];

/** A whole query for each method, about the account `did`. */
const spaceOf = (did) => `at:space/${did}/com.example.space/main`;
const inSpace = (repo) => ({ space: spaceOf(UNKNOWN), repo });
const queries = {
  "com.atproto.sync.getRepo": (did) => ({ did, since: TID }),
  "com.atproto.sync.getBlob": (did) => ({ did, cid: CID }),
  "com.atproto.sync.getBlocks": (did) => ({ did, cids: CID }),
  "com.atproto.sync.getLatestCommit": (did) => ({ did }),
  "com.atproto.sync.getRecord": (did) => ({ did, collection: POST, rkey: TID }),
  "com.atproto.sync.listBlobs": (did) => ({
    did,
    since: TID,
    limit: "1000",
    cursor: CID,
  }),
  "com.atproto.sync.getCheckout": (did) => ({ did }),
  "com.atproto.sync.getHead": (did) => ({ did }),
  "com.atproto.space.getRepo": inSpace,
  "com.atproto.space.getBlob": (did) => ({ ...inSpace(did), cid: CID }),
  "com.atproto.space.getLatestCommit": inSpace,
  "com.atproto.space.getRecord": (did) => ({
    ...inSpace(did),
    collection: POST,
    rkey: TID,
  }),
  "com.atproto.space.listBlobs": (did) => ({
    ...inSpace(did),
    limit: "1",
    cursor: CID,
  }),
  "com.atproto.space.listRecords": (did) => ({
    ...inSpace(did),
    collection: POST,
    limit: "50",
    cursor: "any text & more",
    excludeValues: "true",
  }),
  "com.atproto.space.listRepoOps": (did) => ({
    ...inSpace(did),
    since: TID,
    limit: "50",
    cursor: `${TID}/3`,
    excludeValues: "false",
  }),
};

let world, pds, account;
let counter = 0;

/** A TLS server for both hosts. `answer` handles a request; `requests` are
 * those it got, each with a promise for the end of its connection. */
async function startPds() {
  const directory = mkdtempSync(join(tmpdir(), "read-proxy-"));
  const [key, cert] = ["key.pem", "cert.pem"].map((name) =>
    join(directory, name),
  );
  try {
    execFileSync(
      "/usr/bin/openssl",
      [
        ...["req", "-x509", "-newkey", "ec", "-nodes", "-days", "2"],
        ...["-pkeyopt", "ec_paramgen_curve:P-256", "-subj", "/CN=fixture"],
        ...["-addext", "subjectAltName=DNS:*.example.test"],
        ...["-keyout", key, "-out", cert],
      ],
      { stdio: "ignore" },
    );
    const found = { requests: [], ca: readFileSync(cert) };
    const server = https.createServer(
      { key: readFileSync(key), cert: found.ca },
      (req, res) => {
        const closed = once(res, "close");
        found.requests.push({ req, closed });
        found.answer(req, res);
      },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    found.port = server.address().port;
    found.close = () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    };
    return found;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const basic = (password) =>
  `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;

before(async () => {
  pds = await startPds();
  const { request } = https;
  world = await createProtocolWorld({
    configuration: { migrationMaxBytes: MAX_BYTES },
    adminUcanSigner: await UcanRootSigner.fromHex(
      randomBytes(32).toString("hex"),
    ),
  });
  const stubbed = https.request;
  https.request = (url, options, callback) =>
    Object.hasOwn(REPOSITORY_READS, url.pathname.slice("/xrpc/".length))
      ? request(url, { ...options, ca: pds.ca, port: pds.port }, callback)
      : stubbed(url, options, callback);
  account = await world.signUp("reader");
});
after(async () => {
  await world?.close();
  await pds?.close();
});
beforeEach(async () => {
  pds.requests.length = 0;
  pds.answer = (_req, res) => res.end("content");
  // The password is counted by address, and all requests here have one.
  for (const { route } of world.app._router.stack)
    for (const { handle } of route?.stack ?? [])
      for (const key of ["127.0.0.1", ...world.hosts.map(({ id }) => id)])
        await handle.resetKey?.(key);
  await world.db.remove(
    "key_value_state",
    like(world.db.tables.key_value_state.key, "admin-auth-ip:%"),
  );
});

const newKey = async (preset = "read", hostId = HERE) => {
  const { key, secret } = await world.succeeds(`${ADMIN}createAdminKey`, {
    ...world.asAdmin(),
    body: {
      hostId,
      label: "a tool",
      preset,
      expiresAt: Date.now() + 3_600_000,
    },
  });
  return { ...key, secret };
};
/** Puts the account on another PDS, as a finished move does. */
const place = (did, pds_id) =>
  world.db.transact(async () => {
    const isAccount = eq(world.db.tables.accounts.did, did);
    const [{ data }] = await world.db.read("accounts", { where: isAccount });
    const { url: pdsUrl } = world.hosts.find(({ id }) => id === pds_id);
    await world.db.update(
      "accounts",
      { pds_id, data: JSON.stringify({ ...JSON.parse(data), pdsUrl }) },
      isAccount,
    );
  });
const newAccount = () => world.signUp(`read${(counter += 1)}`);

/** Reads with a client that sees whether the answer was whole. `error` is set
 * when the connection closed before any of it. */
const read = (
  password,
  nsid,
  query,
  { method = "GET", headers = {}, port = world.port, onResponse } = {},
) =>
  new Promise((resolve) => {
    const outgoing = http.request(
      {
        host: "127.0.0.1",
        port,
        path: `/xrpc/${nsid}?${new URLSearchParams(query)}`,
        method,
        agent: false,
        headers: {
          host: new URL(world.config.issuer).host,
          ...(password ? { authorization: basic(password) } : {}),
          ...headers,
        },
      },
      (response) => {
        const chunks = [];
        response.on("error", () => {});
        response.on("close", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
            isWhole: response.complete,
          }),
        );
        if (onResponse) onResponse(response, outgoing);
        response.on("data", (chunk) => chunks.push(chunk));
      },
    );
    outgoing.on("error", (error) => resolve({ error }));
    outgoing.end();
  });
const refusal = async (...request) => {
  const { status, body } = await read(...request);
  return [status, JSON.parse(body)];
};
/** The log lines of the reads from now on. */
const linesOf = (t) => {
  const lines = [];
  t.mock.method(console, "info", (line) => {
    const event = JSON.parse(line);
    if (event.event === "admin.read_proxy") lines.push(event);
  });
  return lines;
};
const outcomeOf = async (lines) => {
  for (let turn = 0; !lines.length && turn < 1_000; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  return lines.map(({ outcome }) => outcome);
};

test("the forwarded methods, their parameters and their errors are those of the pinned lexicons", () => {
  assert.deepEqual(
    Object.keys(REPOSITORY_READS).sort(),
    Object.keys(queries).sort(),
  );
  assert.equal(Object.keys(queries).length, 15);
  for (const [nsid, { parameters, errors }] of Object.entries(
    REPOSITORY_READS,
  )) {
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(parameters).map(
          ([name, { isOptional = false, isList = false }]) => [
            name,
            { isOptional, isList },
          ],
        ),
      ),
      protocol.parametersOf(nsid),
      nsid,
    );
    assert.deepEqual(
      [...errors].sort(),
      protocol
        .getDef(nsid)
        .errors.map(({ name }) => name)
        .sort(),
      nsid,
    );
  }
});

test("each read goes to the account's PDS alone, with the password of that PDS and nothing of the caller", async (t) => {
  const key = await newKey();
  for (const [nsid, queryOf] of Object.entries(queries))
    await t.test(nsid, async () => {
      const content = randomBytes(70_000);
      pds.answer = (_req, res) =>
        res
          .writeHead(200, { "content-type": "application/vnd.ipld.car" })
          .end(content);
      for (const [password, host] of [
        [key.secret, 0],
        [world.config.adminPassword, 0],
        // The account has moved: the other PDS is asked, and only it.
        [world.config.adminPassword, 1],
      ]) {
        const { id, adminPassword } = world.hosts[host];
        await place(account.did, id);
        pds.requests.length = 0;
        const query = queryOf(account.did);
        const answer = await read(password, nsid, query, {
          headers: {
            cookie: "a=b",
            "accept-signature": "sig=()",
            "accept-encoding": "gzip",
            "x-forwarded-for": "192.0.2.1",
            "user-agent": "a tool",
            range: "bytes=0-1",
          },
        });
        assert.equal(answer.status, 200);
        assert.ok(answer.isWhole);
        assert.ok(answer.body.equals(content));
        assert.equal(
          answer.headers["content-type"],
          "application/vnd.ipld.car",
        );
        assert.equal(pds.requests.length, 1);
        const [{ req }] = pds.requests;
        const url = new URL(req.url, "https://pds.invalid");
        assert.equal(req.method, "GET");
        assert.equal(url.pathname, `/xrpc/${nsid}`);
        assert.deepEqual(Object.fromEntries(url.searchParams), query);
        assert.deepEqual(req.headers, {
          host: `${id}.example.test:${pds.port}`,
          connection: "close",
          authorization: basic(adminPassword),
          "accept-encoding": "identity",
        });
      }
      await place(account.did, HERE);
    });
});

test("a delegate reads what its chain allows with one signed request for each read", async () => {
  const delegate = await newDelegate();
  const created = await world.succeeds(`${ADMIN}createAdminKey`, {
    ...world.asAdmin(),
    body: {
      hostId: HERE,
      label: "a backup",
      preset: "read",
      expiresAt: Date.now() + 3_600_000,
      audienceDid: delegate.did,
    },
  });
  const holder = await openGrant(delegate, created);
  const { did } = account;
  const reader = await holder.delegate(await newDelegate(), {
    cmd: "/atproto/admin/read/sync",
    pol: [["==", ".input.did", did]],
  });
  const headersFor = async (nsid, input) => ({
    authorization: await reader.authorize({ command: commandOf(nsid), input }),
  });
  for (const nsid of [GET_REPO, "com.atproto.sync.listBlobs"]) {
    const query = queries[nsid](did);
    const headers = await headersFor(nsid, query);
    const answer = await read(null, nsid, query, { headers });
    assert.equal(answer.status, 200);
    assert.equal(String(answer.body), "content");
    const [status] = await refusal(null, nsid, query, { headers });
    assert.equal(status, 401);
  }
  assert.equal(pds.requests.length, 2);
  const listing = "com.atproto.space.listRecords";
  for (const [nsid, query] of [
    [GET_REPO, { did: (await newAccount()).did }],
    [listing, queries[listing](did)],
  ]) {
    const headers = await headersFor(nsid, query);
    const [status] = await refusal(null, nsid, query, { headers });
    assert.equal(status, 403, nsid);
  }
  assert.equal(pds.requests.length, 2);
});

test("an answer cannot act as a page or a script of Entryway, whatever the PDS sends", async () => {
  const { secret } = await newKey();
  const page = "<script>alert(document.domain)</script>";
  const answerWith = async (headers) => {
    pds.answer = (_req, res) => res.writeHead(200, headers).end(page);
    return read(secret, GET_REPO, { did: account.did });
  };
  const { status, body, headers } = await answerWith({
    "content-type": "text/html",
    "set-cookie": ["entryway_admin_session=chosen; Path=/", "b=c"],
    location: "https://elsewhere.example/",
    refresh: "0; url=https://elsewhere.example/",
    link: "</x>; rel=preload",
    "content-security-policy": "default-src *",
    "content-disposition": "inline",
    "x-content-type-options": "none",
    "cache-control": "public, max-age=3600",
    "access-control-allow-origin": "*",
    "service-worker-allowed": "/",
    "www-authenticate": "Basic",
    "x-request-id": "chosen",
  });
  assert.equal(status, 200);
  assert.equal(body.toString(), page);
  const {
    date: _date,
    "x-request-id": requestId,
    "x-entryway-instance": _instance,
    ratelimit: _limit,
    "ratelimit-policy": _policy,
    ...rest
  } = headers;
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(rest, {
    "content-type": "text/html",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "content-disposition": "attachment",
    "cache-control": "private, no-store",
    connection: "close",
    "transfer-encoding": "chunked",
  });

  for (const [given, sent] of [
    ["image/png", "image/png"],
    ['text/plain; charset="utf-8"', "text/plain;charset=utf-8"],
    ["nonsense", "application/octet-stream"],
    ["text/html, text/plain", "application/octet-stream"],
    ["text/", "application/octet-stream"],
    [undefined, "application/octet-stream"],
  ]) {
    const answer = await answerWith(given ? { "content-type": given } : {});
    assert.equal(answer.headers["content-type"], sent, given);
  }
});

test("what a PDS answers instead of content is told in Entryway's words, with a name of the lexicon at most", async (t) => {
  const { secret } = await newKey();
  const json = (error) => JSON.stringify({ error, message: "own text" });
  const declared = (name) => [
    400,
    { error: name, message: `The PDS of the account answered ${name}` },
  ];
  const refused = [
    400,
    {
      error: "InvalidRequest",
      message: "The PDS of the account refused the request",
    },
  ];
  const hidden = (status, error) => [
    status,
    {
      error,
      message:
        "The operation could not be completed. Retry or inspect service logs.",
    },
  ];
  const unusable = hidden(502, "AccountUnavailable");
  const down = hidden(503, "UpstreamUnavailable");
  const elsewhere = `https://pds1.example.test/xrpc/${GET_REPO}`;
  const cases = {
    "a declared name": [400, json("RepoTakendown"), declared("RepoTakendown")],
    "a declared name with another status": [
      404,
      json("RepoNotFound"),
      declared("RepoNotFound"),
    ],
    "a name that another method declares": [400, json("BlobNotFound"), refused],
    "a name that has advice at Entryway": [
      400,
      json("PdsTakedownPending"),
      refused,
    ],
    "a name that is not text": [400, '{"error":["RepoNotFound"]}', refused],
    "an error that is no JSON": [400, "own text", refused],
    "an error without end": [
      400,
      `${json("RepoNotFound")}${" ".repeat(70_000)}`,
      refused,
    ],
    "a refused password": [401, json("AuthenticationRequired"), unusable],
    "a failure": [500, "own text", down],
    "a failure with a declared name": [502, json("RepoNotFound"), down],
    "a part of the content": [206, "own text", unusable],
    "no content": [204, "", unusable],
    "a redirect": [307, "own text", unusable, { location: elsewhere }],
    "compressed content": [
      200,
      "own text",
      unusable,
      { "content-encoding": "gzip" },
    ],
    "content whose end cannot be told": [
      200,
      "own text",
      unusable,
      { connection: "close" },
      true,
    ],
  };
  for (const [
    name,
    [status, body, expected, headers, unframed],
  ] of Object.entries(cases))
    await t.test(name, async (sub) => {
      const lines = linesOf(sub);
      pds.answer = (_req, res) => {
        res.useChunkedEncodingByDefault = !unframed;
        res.writeHead(status, {
          "content-type": "application/json",
          ...headers,
        });
        if (unframed) res.write(body);
        res.end(unframed ? undefined : body);
      };
      const answer = await refusal(secret, GET_REPO, { did: account.did });
      assert.deepEqual(answer, expected);
      assert.equal(pds.requests.length, 1);
      assert.deepEqual(await outcomeOf(lines), [expected[1].error]);
    });
  for (const [nsid, { errors }] of Object.entries(REPOSITORY_READS)) {
    const key = await newKey();
    for (const name of errors) {
      pds.answer = (_req, res) => res.writeHead(400).end(json(name));
      assert.deepEqual(
        await refusal(key.secret, nsid, queries[nsid](account.did)),
        declared(name),
      );
    }
  }
  // This one declares no error at all.
  pds.answer = (_req, res) => res.writeHead(400).end(json("RepoNotFound"));
  assert.deepEqual(
    await refusal(secret, "com.atproto.sync.getCheckout", { did: account.did }),
    refused,
  );
});

test("a key reads its own PDS only, and only when it may read", async (t) => {
  const others = await Promise.all(
    ["moderation", "account-write", "invite"].map((preset) => newKey(preset)),
  );
  const { did } = await newAccount();
  const status = (value) =>
    world.db.update(
      "accounts",
      { status: value },
      eq(world.db.tables.accounts.did, did),
    );
  for (const [nsid, queryOf] of Object.entries(queries))
    await t.test(nsid, async () => {
      const key = await newKey();
      const ask = (password, named = did) =>
        refusal(password, nsid, queryOf(named));
      for (const { secret } of others)
        assert.deepEqual(await ask(secret), NOT_ALLOWED);
      for (const password of ["wrong", undefined])
        assert.deepEqual(
          [(await ask(password))[0], (await ask(password))[1].error],
          [401, "AuthRequired"],
        );
      // One refusal, whatever became of the account that is not the key's.
      assert.deepEqual(await ask(key.secret, UNKNOWN), NOT_YOURS);
      await place(did, ELSEWHERE);
      for (const value of ["deleted", "departed", "provisioning", "active"]) {
        await status(value);
        assert.deepEqual(await ask(key.secret), NOT_YOURS, value);
      }
      await place(did, HERE);
      const missing = [
        400,
        { error: "RepoNotFound", message: "Repository not found" },
      ];
      for (const value of ["deleted", "departed", "provisioning"]) {
        await status(value);
        assert.deepEqual(await ask(key.secret), missing, value);
      }
      assert.deepEqual(await ask(world.config.adminPassword), missing);
      assert.deepEqual(await ask(world.config.adminPassword, UNKNOWN), missing);
      await status("active");
      assert.deepEqual(pds.requests, []);
      assert.equal((await read(key.secret, nsid, queryOf(did))).status, 200);
      // The content of an account that is not in use is read as well.
      await world.db.update(
        "accounts",
        { status: "deactivated", takedown_ref: "case-1" },
        eq(world.db.tables.accounts.did, did),
      );
      assert.equal((await read(key.secret, nsid, queryOf(did))).status, 200);
      await world.db.update(
        "accounts",
        { status: "active", takedown_ref: null },
        eq(world.db.tables.accounts.did, did),
      );
    });
  const key = await newKey();
  await world.succeeds(`${ADMIN}revokeAdminKey`, {
    ...world.asAdmin(),
    body: { keyId: key.id },
  });
  pds.requests.length = 0;
  assert.equal((await refusal(key.secret, GET_REPO, { did }))[0], 401);
  assert.deepEqual(pds.requests, []);
});

test("in a Space the account is the repository's, and not the one that owns the Space", async () => {
  const { secret } = await newKey();
  const { did } = await newAccount();
  await place(did, ELSEWHERE);
  const [own, foreign] = [account.did, did];
  for (const nsid of Object.keys(queries).filter((name) =>
    name.startsWith("com.atproto.space."),
  )) {
    const query = queries[nsid](foreign);
    assert.deepEqual(
      await refusal(secret, nsid, { ...query, space: spaceOf(own) }),
      NOT_YOURS,
      nsid,
    );
    // Another parameter that names an account has no say.
    assert.deepEqual(
      await refusal(secret, nsid, { ...query, did: own }),
      NOT_YOURS,
      nsid,
    );
  }
  assert.deepEqual(pds.requests, []);
});

test("no other method is forwarded, and none for a change", async () => {
  for (const [method, nsid, expectedStatus] of [
    ["GET", "com.atproto.sync.listRepos", 404],
    ["GET", "com.atproto.sync.getRepoStatus", 404],
    ["GET", "com.atproto.space.listSpaces", 501],
    ["GET", "com.atproto.space.listWriters", 501],
    ["GET", "com.atproto.repo.getRecord", 404],
    ["GET", "com.atproto.sync.getRepo/../../admin", 404],
    ["POST", "com.atproto.space.createRecord", 501],
    ["POST", GET_REPO, 404],
  ]) {
    const { status, body } = await read(
      world.config.adminPassword,
      nsid,
      { did: account.did },
      { method },
    );
    assert.equal(status, expectedStatus, nsid);
    if (expectedStatus === 501) {
      assert.equal(JSON.parse(body).error, "MethodNotImplemented", nsid);
    }
  }
  assert.deepEqual(pds.requests, []);
});

test("the query for the PDS holds the declared parameters only, and each as the lexicon has it", async (t) => {
  const { did } = account;
  const LIST = "com.atproto.sync.listBlobs";
  const BLOCKS = "com.atproto.sync.getBlocks";
  const RECORDS = "com.atproto.space.listRecords";
  const space = Object.entries(inSpace(did));
  const accepted = {
    "an undeclared parameter": [
      LIST,
      [
        ["did", did],
        ["repo", UNKNOWN],
        ["DID", UNKNOWN],
        ["repo", "x"],
      ],
      [["did", did]],
    ],
    "an empty value": [
      LIST,
      [
        ["did", ""],
        ["did", did],
        ["limit", ""],
        ["cursor", ""],
      ],
      [["did", did]],
    ],
    "text that looks like more parameters": [
      LIST,
      [
        ["did", did],
        ["cursor", `a&did=${UNKNOWN}#x?limit=1%00\r\n`],
      ],
      [
        ["did", did],
        ["cursor", `a&did=${UNKNOWN}#x?limit=1%00\r\n`],
      ],
    ],
    "a long list": [
      BLOCKS,
      [...Array.from({ length: 40 }, () => ["cids", CID]), ["did", did]],
      [["did", did], ...Array.from({ length: 40 }, () => ["cids", CID])],
    ],
  };
  for (const [name, [nsid, given, sent]] of Object.entries(accepted))
    await t.test(name, async () => {
      assert.ok(protocol.acceptsQuery(nsid, given));
      const { status } = await read(world.config.adminPassword, nsid, given);
      assert.equal(status, 200);
      const { req } = pds.requests.at(-1);
      assert.deepEqual(
        [...new URL(req.url, "https://pds.invalid").searchParams],
        sent,
      );
    });
  pds.requests.length = 0;
  const { secret } = await newKey();
  for (const [nsid, given] of [
    [GET_REPO, []],
    [GET_REPO, [["did", ""]]],
    [GET_REPO, [["did", account.handle]]],
    [
      GET_REPO,
      [
        ["did", did],
        ["did", UNKNOWN],
      ],
    ],
    [
      GET_REPO,
      [
        ["did", did],
        ["did", did],
      ],
    ],
    [GET_REPO, [["did[]", did]]],
    [
      GET_REPO,
      [
        ["did", did],
        ["since", "yesterday"],
      ],
    ],
    [
      LIST,
      [
        ["did", did],
        ["limit", "0"],
      ],
    ],
    [
      LIST,
      [
        ["did", did],
        ["limit", "1001"],
      ],
    ],
    [
      LIST,
      [
        ["did", did],
        ["limit", "-1"],
      ],
    ],
    [
      LIST,
      [
        ["did", did],
        ["limit", "1e2"],
      ],
    ],
    [
      LIST,
      [
        ["did", did],
        ["cursor", "a"],
        ["cursor", "b"],
      ],
    ],
    [BLOCKS, [["did", did]]],
    [
      BLOCKS,
      [
        ["did", did],
        ["cids", CID],
        ["cids", "bafy"],
      ],
    ],
    [
      "com.atproto.sync.getBlob",
      [
        ["did", did],
        ["cid", "bafy"],
      ],
    ],
    [
      "com.atproto.sync.getRecord",
      [
        ["did", did],
        ["collection", "posts"],
        ["rkey", TID],
      ],
    ],
    [
      "com.atproto.sync.getRecord",
      [
        ["did", did],
        ["collection", POST],
        ["rkey", "a/b"],
      ],
    ],
    [RECORDS, [["repo", did]]],
    [
      RECORDS,
      [
        ["repo", did],
        ["space", "at:space/x"],
      ],
    ],
    [RECORDS, [...space, ["excludeValues", "yes"]]],
  ]) {
    const about = `${nsid} ${JSON.stringify(given)}`;
    assert.equal(protocol.acceptsQuery(nsid, given), false, about);
    const [status, { error }] = await refusal(secret, nsid, given);
    assert.deepEqual([status, error], [400, "InvalidRequest"], about);
  }
  assert.deepEqual(pds.requests, []);
});

test("a HEAD request asks the PDS for no content either", async () => {
  for (const [sent, length] of [
    [{ "content-length": "1234567" }, "1234567"],
    [{}, undefined],
  ]) {
    pds.answer = (_req, res) =>
      res.writeHead(200, { "content-type": "image/png", ...sent }).end();
    const { status, headers, body } = await read(
      world.config.adminPassword,
      GET_REPO,
      { did: account.did },
      { method: "HEAD" },
    );
    assert.equal(pds.requests.at(-1).req.method, "HEAD");
    assert.equal(status, 200);
    assert.equal(headers["content-type"], "image/png");
    assert.equal(headers["content-length"], length);
    assert.equal(body.length, 0);
  }
});

test("a rate limit of the PDS reaches the caller, with a bounded time to wait", async () => {
  const inTwoMinutes = new Date(Date.now() + 120_000).toUTCString();
  for (const [sent, isExpected] of [
    ["7", (value) => value === "7"],
    [inTwoMinutes, (value) => Number(value) > 60 && Number(value) <= 120],
    ["999999999", (value) => value === "3600"],
    ["0", (value) => value === "1"],
    ["soon", (value) => value === undefined],
    [undefined, (value) => value === undefined],
  ]) {
    pds.answer = (_req, res) =>
      res
        .writeHead(429, sent === undefined ? {} : { "retry-after": sent })
        .end(JSON.stringify({ error: "RepoNotFound", message: "own text" }));
    const { status, headers, body } = await read(
      world.config.adminPassword,
      GET_REPO,
      { did: account.did },
    );
    assert.equal(status, 429);
    assert.deepEqual(JSON.parse(body), {
      error: "RateLimitExceeded",
      message:
        "The PDS of the account limits how often it is read; try again later",
    });
    const wait = headers["retry-after"];
    assert.ok(isExpected(wait), `${sent} became ${wait}`);
  }
});

const chunk = Buffer.alloc(64 * 1024, 7);
/** Sends chunks for as long as the connection takes them. */
const sendForever = (res) => {
  const more = () => {
    while (!res.destroyed && res.write(chunk));
  };
  res.on("drain", more);
  more();
};

const bounded = { timeout: 20_000 };
test(
  "an answer over the byte limit is cut off on both sides, and one at the limit is whole",
  bounded,
  async (t) => {
    const { secret } = await newKey();
    const get = () => read(secret, GET_REPO, { did: account.did });
    const lines = linesOf(t);
    pds.answer = (_req, res) => {
      for (let sent = 0; sent < MAX_BYTES; sent += chunk.length)
        res.write(chunk);
      res.end();
    };
    const whole = await get();
    assert.ok(whole.isWhole);
    assert.equal(whole.body.length, MAX_BYTES);
    assert.deepEqual(await outcomeOf(lines), ["ok"]);

    lines.length = 0;
    pds.answer = (_req, res) => sendForever(res);
    const cut = await get();
    assert.ok(cut.error || !cut.isWhole);
    assert.ok((cut.body?.length ?? 0) <= MAX_BYTES);
    await pds.requests[1].closed;
    assert.deepEqual(await outcomeOf(lines), ["PdsResponseTooLarge"]);
  },
);

test(
  "a client that goes away ends the request to the PDS",
  bounded,
  async (t) => {
    const { secret } = await newKey();
    const lines = linesOf(t);
    pds.answer = (_req, res) => res.write("a beginning");
    await read(
      secret,
      GET_REPO,
      { did: account.did },
      {
        onResponse: (response) =>
          response.once("data", () => response.destroy()),
      },
    );
    await pds.requests[0].closed;
    assert.deepEqual(await outcomeOf(lines), ["ClientClosed"]);

    // Also one that goes before the PDS has answered.
    lines.length = 0;
    const client = new AbortController();
    pds.answer = () => client.abort();
    const failed = t.mock.method(console, "error", () => {});
    await assert.rejects(
      world.request(`/xrpc/${GET_REPO}?did=${account.did}`, {
        headers: { authorization: basic(secret) },
        signal: client.signal,
      }),
    );
    await pds.requests[1].closed;
    assert.deepEqual(await outcomeOf(lines), ["ClientClosed"]);
    assert.equal(failed.mock.callCount(), 0);
  },
);

test(
  "a PDS that breaks off never leaves an answer that looks whole",
  bounded,
  async (t) => {
    const { secret } = await newKey();
    const breakOff = (res, headers) => {
      res.writeHead(200, headers);
      res.write("a beginning", () => setTimeout(() => res.destroy(), 20));
    };
    for (const headers of [{}, { "content-length": "1000" }]) {
      const name = Object.keys(headers)[0] ?? "in chunks";
      await t.test(name, async (sub) => {
        const lines = linesOf(sub);
        pds.answer = (_req, res) => breakOff(res, headers);
        const answer = await read(secret, GET_REPO, { did: account.did });
        assert.ok(answer.error || !answer.isWhole);
        assert.deepEqual(await outcomeOf(lines), ["PdsInterrupted"]);
      });
    }
    pds.answer = (_req, res) => res.destroy();
    const [status, { error }] = await refusal(secret, GET_REPO, {
      did: account.did,
    });
    assert.deepEqual([status, error], [503, "UpstreamUnavailable"]);
  },
);

/** A server that forwards one request with other limits than the application. */
async function serveReader(t, limits) {
  const forward = createRepositoryReader({
    placement: world.seeded.placement(),
    registryVerifier: world.seeded.verifier,
    maxBytes: MAX_BYTES,
    ...limits,
  });
  const outcomes = [];
  const server = http.createServer(async (_req, res) => {
    try {
      const request = {
        nsid: GET_REPO,
        query: new URLSearchParams({ did: account.did }),
        errors: [],
        isHead: false,
      };
      const host = { ...world.hosts[0], revision: 1 };
      outcomes.push(await forward(host, request, res));
    } catch (error) {
      outcomes.push(error.error);
      res.writeHead(error.status ?? 500).end("{}");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const get = (options) =>
    read("", GET_REPO, {}, { ...options, port: server.address().port });
  return { get, outcomes };
}

test("a PDS that stalls is cut off on both sides", bounded, async (t) => {
  await t.test("before it answers", async (sub) => {
    const { get, outcomes } = await serveReader(sub, { idleMs: 200 });
    pds.answer = () => {};
    assert.equal((await get()).status, 503);
    assert.deepEqual(outcomes, ["UpstreamUnavailable"]);
    await pds.requests[0].closed;
  });
  await t.test("in the middle", async (sub) => {
    const { get, outcomes } = await serveReader(sub, { idleMs: 200 });
    pds.requests.length = 0;
    pds.answer = (_req, res) => res.write("a beginning");
    const answer = await get();
    assert.equal(answer.body.toString(), "a beginning");
    assert.equal(answer.isWhole, false);
    await pds.requests[0].closed;
    assert.deepEqual(outcomes, ["PdsTimeout"]);
  });
  await t.test("in the middle of an error", async (sub) => {
    const { get, outcomes } = await serveReader(sub, { idleMs: 200 });
    pds.answer = (_req, res) => res.writeHead(400).write("{");
    assert.equal((await get()).status, 503);
    assert.deepEqual(outcomes, ["UpstreamUnavailable"]);
  });
  await t.test("but not when it is only slow", async (sub) => {
    const { get, outcomes } = await serveReader(sub, { idleMs: 200 });
    pds.answer = (_req, res) => {
      let sent = 0;
      const timer = setInterval(() => {
        res.write(".");
        if ((sent += 1) < 12) return;
        clearInterval(timer);
        res.end();
      }, 40);
    };
    const answer = await get();
    assert.ok(answer.isWhole);
    assert.equal(answer.body.length, 12);
    assert.deepEqual(outcomes, ["ok"]);
  });
  await t.test("by sending a little for too long", async (sub) => {
    const { get, outcomes } = await serveReader(sub, {
      idleMs: 5_000,
      totalMs: 500,
    });
    pds.requests.length = 0;
    pds.answer = (_req, res) => {
      const timer = setInterval(() => res.write("."), 20);
      res.on("close", () => clearInterval(timer));
    };
    const answer = await get();
    assert.ok(answer.body.length > 1);
    assert.equal(answer.isWhole, false);
    await pds.requests[0].closed;
    assert.deepEqual(outcomes, ["PdsTimeout"]);
  });
});

test(
  "an answer is not collected for a client that does not take it",
  { timeout: 60_000 },
  async (t) => {
    const TOTAL = 128 * 1024 * 1024;
    let accepted = 0;
    const { get, outcomes } = await serveReader(t, { maxBytes: TOTAL });
    pds.answer = (_req, res) => {
      const more = () => {
        while (accepted < TOTAL) {
          accepted += chunk.length;
          if (!res.write(chunk)) return;
        }
        res.end();
      };
      res.on("drain", more);
      more();
    };
    let held;
    const { body, isWhole } = await get({
      onResponse(response) {
        response.pause();
        setTimeout(() => {
          held = accepted;
          response.resume();
        }, 1_000);
      },
    });
    assert.ok(held < TOTAL / 4, `${held} bytes were taken from the PDS`);
    assert.ok(isWhole);
    assert.equal(body.length, TOTAL);
    assert.deepEqual(outcomes, ["ok"]);
  },
);

test("reads are limited for each key, and by address for the password", async () => {
  const [one, other] = [await newKey(), await newKey()];
  const get = (password) => read(password, GET_REPO, { did: account.did });
  for (const [password, unaffected] of [
    [one.secret, other.secret],
    [world.config.adminPassword, other.secret],
  ]) {
    pds.requests.length = 0;
    for (let turn = 0; turn < 60; turn += 1)
      assert.equal((await get(password)).status, 200);
    // All fifteen share the limit.
    const { status, headers, body } = await read(
      password,
      "com.atproto.space.getRepo",
      inSpace(account.did),
    );
    assert.equal(status, 429);
    assert.equal(JSON.parse(body).error, "RateLimitExceeded");
    assert.ok(Number(headers["retry-after"]) > 0);
    assert.equal(pds.requests.length, 60);
    assert.equal((await get(unaffected)).status, 200);
  }
});

test("refused keys are counted for the reads as for every other method", async () => {
  const { secret } = await newKey();
  const get = (password) => refusal(password, GET_REPO, { did: account.did });
  for (let turn = 0; turn < 60; turn += 1)
    assert.equal((await get(newAdminKey().key))[0], 401);
  assert.deepEqual(await get(secret), [
    429,
    {
      error: "RateLimitExceeded",
      message: "Too many refused admin keys; try again later",
    },
  ]);
  assert.deepEqual(pds.requests, []);
});

test("a read leaves one line that names who read, and no account or content", async (t) => {
  const key = await newKey();
  const lines = linesOf(t);
  for (const [password, by] of [
    [key.secret, { actorRole: "delegated-key", keyId: key.id }],
    [world.config.adminPassword, { actorRole: "fleet-admin" }],
  ]) {
    lines.length = 0;
    const nsid = "com.atproto.sync.getBlob";
    const { headers } = await read(password, nsid, queries[nsid](account.did));
    await outcomeOf(lines);
    assert.deepEqual(lines, [
      {
        event: "admin.read_proxy",
        action: nsid,
        actorDid: null,
        ...by,
        operationId: headers["x-request-id"],
        outcome: "ok",
        hostId: HERE,
      },
    ]);
  }
});

test(
  "one PDS has ten reads open at most, and each way out of one makes room",
  bounded,
  async (t) => {
    const [one, other] = [await newKey(), await newKey()];
    const foreign = await newAccount();
    await place(foreign.did, ELSEWHERE);
    const lines = linesOf(t);
    const query = { did: account.did };
    const beginning = (_req, res) => res.write("a beginning");
    /** Starts a read that stays open. Its answer ends when it is cut. */
    const open = async (password) => {
      const begun = Promise.withResolvers();
      const ended = read(password, GET_REPO, query, {
        onResponse: (response) => {
          if (response.statusCode !== 200) return begun.reject(new Error());
          response.once("data", () => begun.resolve(response));
        },
      });
      const response = await begun.promise;
      return async () => {
        response.destroy();
        await ended;
      };
    };
    const refusedAbove = async (password) => {
      const asked = pds.requests.length;
      for (const nsid of [GET_REPO, "com.atproto.space.getRepo"])
        assert.deepEqual(
          await refusal(password, nsid, queries[nsid](account.did)),
          [
            429,
            {
              error: "RateLimitExceeded",
              message:
                "Too many repository reads of this PDS are open; try again when one has ended",
            },
          ],
        );
      const { headers } = await read(password, GET_REPO, query);
      assert.equal(headers["retry-after"], "5");
      assert.equal(pds.requests.length, asked);
    };
    pds.answer = beginning;
    const cut = [];
    for (let turn = 0; turn < 10; turn += 1)
      cut.push(await open(turn % 2 ? one.secret : other.secret));
    for (const password of [one.secret, world.config.adminPassword])
      await refusedAbove(password);
    pds.answer = (_req, res) => res.end("content");
    assert.equal(
      (await read(world.config.adminPassword, GET_REPO, { did: foreign.did }))
        .status,
      200,
    );

    // Nine stay open, so a place that is not given back is missed at once.
    lines.length = 0;
    await cut.pop()();
    assert.deepEqual(await outcomeOf(lines), ["ClientClosed"]);
    for (const [answer, outcome] of [
      [(_req, res) => res.end("content"), "ok"],
      [(_req, res) => res.writeHead(400).end("{}"), "InvalidRequest"],
      [(_req, res) => res.destroy(), "UpstreamUnavailable"],
      [
        (_req, res) =>
          res.write("a beginning", () => setTimeout(() => res.destroy(), 20)),
        "PdsInterrupted",
      ],
      [(_req, res) => sendForever(res), "PdsResponseTooLarge"],
    ]) {
      lines.length = 0;
      pds.answer = answer;
      await read(one.secret, GET_REPO, query);
      assert.deepEqual(await outcomeOf(lines), [outcome]);
    }
    pds.answer = beginning;
    cut.push(await open(one.secret));
    await refusedAbove(one.secret);
    lines.length = 0;
    await Promise.all(cut.map((end) => end()));
    for (let turn = 0; lines.length < 10 && turn < 1_000; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(lines.length, 10);
  },
);

test(
  "a stop ends a read that the PDS has not answered yet",
  bounded,
  async (t) => {
    const stopping = new AbortController();
    const { get, outcomes } = await serveReader(t, {
      stopping: stopping.signal,
    });
    pds.answer = () => stopping.abort();
    assert.equal((await get()).status, 503);
    await pds.requests[0].closed;
    // One that begins after the stop asks no PDS for anything it would keep.
    pds.answer = (_req, res) => sendForever(res);
    assert.equal((await get()).status, 503);
    assert.deepEqual(outcomes, ["ServiceUnavailable", "ServiceUnavailable"]);
  },
);

test(
  "a stop ends the open reads, and storage closes once all their work is over",
  bounded,
  async (t) => {
    const lines = linesOf(t);
    const { did } = account;
    const get = (options) =>
      read(world.config.adminPassword, GET_REPO, { did }, options);
    // Reads that were cut off before are not waited for.
    pds.answer = (_req, res) => sendForever(res);
    await get();
    assert.deepEqual(await outcomeOf(lines), ["PdsResponseTooLarge"]);
    lines.length = 0;
    pds.answer = (_req, res) => res.write("a beginning");
    await get({
      onResponse: (response) => response.once("data", () => response.destroy()),
    });
    assert.deepEqual(await outcomeOf(lines), ["ClientClosed"]);

    lines.length = 0;
    const begun = Promise.withResolvers();
    const cut = get({
      onResponse: (response) => response.once("data", begun.resolve),
    });
    await begun.promise;
    // Only what the application waits for: the server itself stays open.
    const server = {
      prependListener() {},
      closeIdleConnections() {},
      close: (done) => done(),
    };
    let endedBefore;
    const outcome = await world.lifecycle.stop(server, async () => {
      endedBefore = lines.map((line) => line.outcome);
    });
    assert.equal(outcome, "complete");
    assert.deepEqual(endedBefore, ["ServiceStopping"]);
    const answer = await cut;
    assert.ok(answer.error || !answer.isWhole);
    await pds.requests.at(-1).closed;
  },
);

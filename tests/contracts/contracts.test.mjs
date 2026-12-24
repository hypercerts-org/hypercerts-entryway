import assert from "node:assert/strict";
import { before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MIMEType } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import {
  SignJWT,
  importJWK,
  generateKeyPair,
  exportJWK,
  calculateJwkThumbprint,
} from "jose";

const integration = process.env.SERVICE_CONFIG_PATH ? test : test.skip;
let config, account, pds, privateKey, dpopKey, dpopJwk, jkt;
const nonces = new Map();
before(async () => {
  if (!process.env.SERVICE_CONFIG_PATH) return;
  config = await readSandboxConfig();
  const db = new DatabaseSync("/entryway-data/account-authority.sqlite", {
    readOnly: true,
  });
  const rows = db
    .prepare("SELECT data FROM accounts WHERE status='active' ORDER BY rowid")
    .all()
    .map((r) => JSON.parse(r.data));
  db.close();
  account = rows.find((r) => r.pdsId === "pds1");
  assert.ok(
    account,
    "Run browser tests first to create a verified account on pds1",
  );
  pds = config.pds.find((p) => p.id === account.pdsId);
  privateKey = await importJWK(config.jwtJwk, "ES256K");
  dpopKey = (await generateKeyPair("ES256")).privateKey;
  const { d, ...publicKey } = await exportJWK(dpopKey);
  dpopJwk = publicKey;
  jkt = await calculateJwkThumbprint(dpopJwk);
});
const sha = (x) => createHash("sha256").update(x).digest("base64url");
const fullScope = "atproto transition:generic transition:email identity:handle";
// Entryway refuses an access token it has no stored row for, as a stock PDS
// does. These tokens are minted here rather than by the provider, so record
// each one the way the provider records the tokens it issues.
function storeIssuedToken(jti, did) {
  const db = new DatabaseSync("/entryway-data/account-authority.sqlite");
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      "INSERT OR REPLACE INTO key_value_state (namespace, key, value) VALUES (?, ?, ?)",
    ).run(
      "oauth:tokens",
      jti,
      JSON.stringify({
        data: { did },
        currentRefreshToken: null,
        refreshTokens: [],
        previousIds: [],
      }),
    );
  } finally {
    db.close();
  }
}
async function access(overrides = {}, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const jti = overrides.jti ?? `tok-${randomBytes(16).toString("hex")}`;
  storeIssuedToken(jti, overrides.sub ?? account.did);
  return new SignJWT({
    iss: config.issuer,
    sub: account.did,
    aud: pds.did,
    iat: now,
    exp: now + 300,
    jti,
    client_id: `${config.clientUrl}/client-metadata.json`,
    scope: fullScope,
    cnf: { jkt },
    ...overrides,
  })
    .setProtectedHeader({ alg: "ES256K", typ: "at+jwt", ...header })
    .sign(privateKey);
}
async function proof(url, token, method = "GET", extra = {}) {
  return new SignJWT({
    jti: randomBytes(16).toString("hex"),
    iat: Math.floor(Date.now() / 1000),
    htm: method,
    htu: new URL(url).origin + new URL(url).pathname,
    ath: sha(token),
    ...(nonces.has(new URL(url).origin)
      ? { nonce: nonces.get(new URL(url).origin) }
      : {}),
    ...extra,
  })
    .setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk: dpopJwk })
    .sign(dpopKey);
}
async function request(url, token, { method = "GET", body, ...options } = {}) {
  let response;
  for (let attempt = 0; attempt < 2; attempt++) {
    response = await fetch(url, {
      method,
      headers: {
        authorization: `DPoP ${token}`,
        dpop: await proof(url, token, method),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      ...options,
    });
    const nonce = response.headers.get("dpop-nonce");
    if (nonce) nonces.set(new URL(url).origin, nonce);
    if (response.status !== 401 || !nonce || attempt === 1) break;
    const text = await response.clone().text();
    if (!text.includes("use_dpop_nonce") && !text.includes("nonce")) break;
    await response.arrayBuffer();
  }
  return response;
}
const endpoint = (origin, nsid) => `${origin}/xrpc/${nsid}`;
const sessionUrl = () => endpoint(pds.url, "com.atproto.server.getSession");

integration(
  "both unmodified PDS instances advertise the entryway issuer and no embedded authorize UI",
  async () => {
    for (const p of config.pds) {
      const metadata = await fetch(
        `${p.url}/.well-known/oauth-protected-resource`,
      ).then((r) => r.json());
      assert.deepEqual(metadata.authorization_servers, [config.issuer]);
      assert.equal(metadata.resource, p.url);
      assert.equal(
        (await fetch(`${p.url}/oauth/authorize`, { redirect: "manual" }))
          .status,
        404,
      );
    }
    const metadata = await fetch(
      `${config.issuer}/.well-known/oauth-authorization-server`,
    ).then((r) => r.json());
    assert.equal(metadata.issuer, config.issuer);
    assert.equal(metadata.require_pushed_authorization_requests, true);
    assert.ok(metadata.dpop_signing_alg_values_supported.includes("ES256"));
  },
);
integration(
  "handle HTTPS resolution and PLC document agree on the actual PDS",
  async () => {
    assert.equal(
      await fetch(`https://${account.handle}/.well-known/atproto-did`).then(
        (r) => r.text(),
      ),
      account.did,
    );
    const document = await fetch(`${config.plcUrl}/${account.did}`).then((r) =>
      r.json(),
    );
    assert.ok(document.alsoKnownAs.includes(`at://${account.handle}`));
    assert.equal(
      document.service.find((s) => s.type === "AtprotoPersonalDataServer")
        .serviceEndpoint,
      pds.url,
    );
    assert.equal(
      (await fetch(`${pds.url}/.well-known/atproto-did`)).status,
      404,
    );
    for (const p of config.pds) {
      const result = await fetch(
        `${p.url}/xrpc/com.atproto.identity.resolveHandle?handle=${account.handle}`,
      ).then((r) => r.json());
      assert.equal(result.did, account.did);
    }
  },
);
integration(
  "OAuth session traverses PDS service-auth proxy and works directly at entryway",
  async () => {
    const token = await access();
    for (const origin of [pds.url, config.issuer]) {
      const r = await request(
        endpoint(origin, "com.atproto.server.getSession"),
        token,
      );
      const body = await r.json();
      assert.equal(r.status, 200, JSON.stringify(body));
      assert.equal(body.did, account.did);
      assert.equal(body.email, account.email);
    }
  },
);
integration(
  "email is removed for OAuth scopes without account email permission on both origins",
  async () => {
    const token = await access({ scope: "atproto" });
    for (const origin of [pds.url, config.issuer]) {
      const r = await request(
        endpoint(origin, "com.atproto.server.getSession"),
        token,
      );
      assert.equal(r.status, 200, await r.clone().text());
      const data = await r.json();
      assert.equal(data.email, undefined);
      assert.equal(data.emailConfirmed, undefined);
    }
  },
);
for (const [name, claims, header] of [
  ["wrong issuer", { iss: "https://wrong.entryway.atmosbox.test" }],
  ["wrong audience", { aud: "did:web:wrong.entryway.atmosbox.test" }],
  ["expired access", { exp: 1 }],
  ["missing atproto scope", { scope: "transition:generic" }],
  ["wrong DPoP binding", { cnf: { jkt: "wrong" } }],
  ["invalid upstream token identifier", { jti: "not-a-token-id" }],
  ["unsupported JWT key identifier", {}, { kid: "entryway-signing-1" }],
])
  integration(`PDS rejects ${name}`, async () => {
    const r = await request(sessionUrl(), await access(claims, header));
    assert.equal(r.status, 401, await r.text());
  });
integration("OAuth token cannot be used as a Bearer credential", async () => {
  const r = await fetch(sessionUrl(), {
    headers: { authorization: `Bearer ${await access()}` },
  });
  const data = await r.json();
  assert.equal(r.status, 400);
  assert.equal(data.error, "InvalidToken");
});
integration(
  "DPoP nonce is mandatory, and proof replay is rejected",
  async () => {
    const token = await access();
    const url = sessionUrl();
    const first = await fetch(url, {
      headers: {
        authorization: `DPoP ${token}`,
        dpop: await proof(url, token, "GET", { nonce: undefined }),
      },
    });
    assert.equal(first.status, 401);
    assert.ok(first.headers.get("dpop-nonce"));
    nonces.set(pds.url, first.headers.get("dpop-nonce"));
    const validProof = await proof(url, token);
    const one = await fetch(url, {
      headers: { authorization: `DPoP ${token}`, dpop: validProof },
    });
    assert.equal(one.status, 200, await one.text());
    const two = await fetch(url, {
      headers: { authorization: `DPoP ${token}`, dpop: validProof },
    });
    assert.equal(two.status, 401, await two.text());
  },
);
for (const [name, extra] of [
  ["method", { htm: "POST" }],
  [
    "URL",
    {
      htu: "https://elsewhere.entryway.atmosbox.test/xrpc/com.atproto.server.getSession",
    },
  ],
  ["token hash", { ath: "wrong" }],
])
  integration(`DPoP binds the ${name}`, async () => {
    const token = await access();
    await request(sessionUrl(), token);
    const r = await fetch(sessionUrl(), {
      headers: {
        authorization: `DPoP ${token}`,
        dpop: await proof(sessionUrl(), token, "GET", extra),
      },
    });
    assert.equal(r.status, 401, await r.text());
  });
integration("a PDS1 token cannot authorize on PDS2", async () => {
  const pds2 = config.pds.find((p) => p.id === "pds2");
  const r = await request(
    endpoint(pds2.url, "com.atproto.server.getSession"),
    await access(),
  );
  assert.equal(r.status, 401, await r.text());
});
integration(
  "repo permissions restrict collection writes; valid writes are readable",
  async () => {
    const url = endpoint(pds.url, "com.atproto.repo.createRecord");
    const body = {
      repo: account.did,
      collection: "org.hypercerts.spike.note",
      validate: false,
      record: {
        $type: "org.hypercerts.spike.note",
        text: "Contract test",
        createdAt: new Date().toISOString(),
      },
    };
    for (const scope of [
      "atproto",
      "atproto repo:org.example.other?action=create",
    ]) {
      const r = await request(url, await access({ scope }), {
        method: "POST",
        body,
      });
      assert.equal(r.status, 403, await r.text());
    }
    const r = await request(
      url,
      await access({
        scope: "atproto repo:org.hypercerts.spike.note?action=create",
      }),
      { method: "POST", body },
    );
    assert.equal(r.status, 200, await r.clone().text());
    const created = await r.json();
    const rkey = created.uri.split("/").at(-1);
    const read = await fetch(
      `${pds.url}/xrpc/com.atproto.repo.getRecord?repo=${account.did}&collection=org.hypercerts.spike.note&rkey=${rkey}`,
    ).then((r) => r.json());
    assert.deepEqual(read.value, body.record);
  },
);
integration(
  "legacy access remains a distinct PDS contract and refresh uses entryway audience",
  async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      sub: account.did,
      aud: pds.did,
      iat: now,
      exp: now + 300,
      jti: randomBytes(16).toString("hex"),
      scope: "com.atproto.access",
    })
      .setProtectedHeader({ alg: "ES256K", typ: "at+jwt" })
      .sign(privateKey);
    const r = await fetch(sessionUrl(), {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(r.status, 200, await r.text());
    for (const [aud, expectedError] of [
      [config.serviceDid, "InvalidToken"],
      [pds.did, "InvalidToken"],
    ]) {
      const refresh = await new SignJWT({
        sub: account.did,
        aud,
        iat: now,
        exp: now + 300,
        jti: "test-refresh",
        scope: "com.atproto.refresh",
      })
        .setProtectedHeader({ alg: "ES256K", typ: "refresh+jwt" })
        .sign(privateKey);
      const r = await fetch(
        endpoint(pds.url, "com.atproto.server.refreshSession"),
        {
          method: "POST",
          headers: { authorization: `Bearer ${refresh}` },
        },
      );
      const data = await r.json();
      assert.equal(r.status, 400, JSON.stringify(data));
      assert.equal(data.error, expectedError);
    }
  },
);
integration(
  "unauthenticated sensitive account APIs require credentials or challenge proof",
  async () => {
    for (const nsid of [
      "com.atproto.server.createAppPassword",
      "com.atproto.identity.signPlcOperation",
      "com.atproto.server.updateEmail",
      "com.atproto.server.activateAccount",
    ]) {
      const r = await fetch(endpoint(config.issuer, nsid), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(r.status, 401, nsid);
      assert.equal((await r.json()).error, "AuthRequired", nsid);
    }
  },
);
integration(
  "DPoP on passthrough-proxied methods fails cleanly without routing loops",
  async () => {
    const r = await request(
      endpoint(pds.url, "com.atproto.server.activateAccount"),
      await access(),
      {
        method: "POST",
        body: {},
      },
    );
    assert.equal(r.status, 403, await r.text());
  },
);
integration(
  "Entryway refuses an app's OAuth token as the pinned PDS does",
  async () => {
    const token = await access({ scope: "atproto" });
    const forbidden = { status: 403, error: "Forbidden" };
    const scopeMissing = { status: 403, error: "ScopeMissingError" };
    for (const [nsid, options, expected] of [
      [
        "com.atproto.server.updateEmail",
        { method: "POST", body: { email: "unused@example.com" } },
        forbidden,
      ],
      [
        "com.atproto.server.requestAccountDelete",
        { method: "POST" },
        forbidden,
      ],
      ["com.atproto.server.activateAccount", { method: "POST" }, forbidden],
      ["com.atproto.temp.checkSignupQueue", { method: "GET" }, forbidden],
      [
        "com.atproto.server.requestEmailConfirmation",
        { method: "POST" },
        scopeMissing,
      ],
      [
        "com.atproto.identity.requestPlcOperationSignature",
        { method: "POST" },
        scopeMissing,
      ],
    ]) {
      const answers = {};
      for (const [where, origin] of [
        ["pds", pds.url],
        ["entryway", config.issuer],
      ]) {
        const r = await request(endpoint(origin, nsid), token, options);
        answers[where] = { status: r.status, error: (await r.json()).error };
      }
      assert.deepEqual(answers, { pds: expected, entryway: expected }, nsid);
    }
  },
);
integration(
  "unauthenticated direct creation cannot bypass verified onboarding",
  async () => {
    for (const p of config.pds) {
      const r = await fetch(
        endpoint(p.url, "com.atproto.server.createAccount"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            handle: `bypass-${Date.now()}.entryway.atmosbox.test`,
            email: "bypass@example.com",
            password: "not-an-entryway-credential",
          }),
        },
      );
      assert.equal(r.status, 400, await r.text());
    }
    const r = await fetch(
      endpoint(config.issuer, "com.atproto.server.createAccount"),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "bypass@example.com",
          handle: `bypass-${Date.now()}.entryway.atmosbox.test`,
          password: "not-an-entryway-credential",
        }),
      },
    );
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, "InvalidToken");
  },
);
integration(
  "blob upload, record attachment, public retrieval and repository CAR export work",
  async () => {
    const token = await access();
    const url = endpoint(pds.url, "com.atproto.repo.uploadBlob");
    const bytes = Buffer.from("authenticated blob round trip");
    let uploaded;
    for (let i = 0; i < 2; i++) {
      uploaded = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `DPoP ${token}`,
          dpop: await proof(url, token, "POST"),
          "content-type": "text/plain",
        },
        body: bytes,
      });
      const nonce = uploaded.headers.get("dpop-nonce");
      if (nonce) nonces.set(pds.url, nonce);
      if (uploaded.status !== 401) break;
    }
    assert.equal(uploaded.status, 200, await uploaded.clone().text());
    const { blob } = await uploaded.json();
    assert.ok(blob.ref.$link);
    const write = await request(
      endpoint(pds.url, "com.atproto.repo.createRecord"),
      token,
      {
        method: "POST",
        body: {
          repo: account.did,
          collection: "org.hypercerts.spike.note",
          validate: false,
          record: {
            $type: "org.hypercerts.spike.note",
            text: "Blob attachment",
            attachment: blob,
            createdAt: new Date().toISOString(),
          },
        },
      },
    );
    assert.equal(write.status, 200, await write.text());
    const read = await fetch(
      `${pds.url}/xrpc/com.atproto.sync.getBlob?did=${account.did}&cid=${blob.ref.$link}`,
    );
    assert.equal(read.status, 200);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
    const car = await fetch(
      `${pds.url}/xrpc/com.atproto.sync.getRepo?did=${account.did}`,
    );
    assert.equal(car.status, 200);
    assert.match(
      car.headers.get("content-type"),
      /application\/vnd\.ipld\.car/,
    );
    assert.ok((await car.arrayBuffer()).byteLength > 100);
  },
);
integration(
  "stock PDS event stream publishes an authenticated repository write",
  async (t) => {
    const { decodeAll } = await import("@atproto/lex-cbor");
    const ws = new WebSocket(
      pds.url.replace("https:", "wss:") +
        "/xrpc/com.atproto.sync.subscribeRepos",
    );
    ws.binaryType = "arraybuffer";
    t.after(() => ws.close());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Firehose connection timed out")),
        10_000,
      );
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("Firehose connection failed"));
        },
        { once: true },
      );
    });
    const rkey = `stream-${Date.now()}`;
    const commit = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Matching commit did not appear on firehose")),
        15_000,
      );
      ws.addEventListener("message", ({ data }) => {
        try {
          const [header, body] = decodeAll(new Uint8Array(data));
          if (
            header.op === 1 &&
            header.t === "#commit" &&
            body.repo === account.did &&
            body.ops.some(
              (op) => op.path === `org.hypercerts.spike.note/${rkey}`,
            )
          ) {
            clearTimeout(timer);
            resolve(body);
          }
        } catch (error) {
          clearTimeout(timer);
          reject(error);
        }
      });
    });
    const r = await request(
      endpoint(pds.url, "com.atproto.repo.createRecord"),
      await access(),
      {
        method: "POST",
        body: {
          repo: account.did,
          collection: "org.hypercerts.spike.note",
          rkey,
          validate: false,
          record: {
            $type: "org.hypercerts.spike.note",
            text: "Firehose contract",
            createdAt: new Date().toISOString(),
          },
        },
      },
    );
    assert.equal(r.status, 200, await r.text());
    const event = await commit;
    assert.ok(event.seq > 0);
    assert.ok(event.blocks.byteLength > 0);
  },
);

integration(
  "stock PDS dereferences a scope CID and enforces its collection permissions",
  async () => {
    const scope = "atproto repo:org.hypercerts.spike.note?action=create";
    const registration = await fetch(
      `${config.issuer}/xrpc/org.hypercerts.entryway.admin.registerScopeReference`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`,
        },
        body: JSON.stringify({ scope }),
      },
    );
    assert.equal(registration.status, 200);
    const { ref } = await registration.json();
    const token = await access({ scope: ref });
    const write = (collection) =>
      request(endpoint(pds.url, "com.atproto.repo.createRecord"), token, {
        method: "POST",
        body: {
          repo: account.did,
          collection,
          validate: false,
          record: { $type: collection, text: "Scope reference probe" },
        },
      });
    const accepted = await write("org.hypercerts.spike.note");
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.ok((await accepted.json()).uri.startsWith(`at://${account.did}/`));
    const denied = await write("org.hypercerts.spike.denied");
    assert.equal(denied.status, 403, await denied.clone().text());
    assert.equal((await denied.json()).error, "ScopeMissingError");
  },
);

/** Opens the PDS identity stream. Its `event` settles with the event that names
 * `handle` for the test account, once it arrives. */
async function watchIdentity(t, handle) {
  const { decodeAll } = await import("@atproto/lex-cbor");
  const ws = new WebSocket(
    pds.url.replace("https:", "wss:") + "/xrpc/com.atproto.sync.subscribeRepos",
  );
  ws.binaryType = "arraybuffer";
  t.after(() => ws.close());
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Identity stream did not open")),
      10000,
    );
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("Identity stream failed"));
      },
      { once: true },
    );
  });
  const event = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Identity event missing")),
      15000,
    );
    t.after(() => clearTimeout(timer));
    ws.addEventListener("message", ({ data }) => {
      const [header, body] = decodeAll(new Uint8Array(data));
      if (
        header.t === "#identity" &&
        body.did === account.did &&
        body.handle === handle
      ) {
        clearTimeout(timer);
        resolve(body);
      }
    });
  });
  return { event };
}
const updateHandleAtPds = async (handle) =>
  request(
    endpoint(pds.url, "com.atproto.identity.updateHandle"),
    await access(),
    {
      method: "POST",
      body: { handle },
    },
  );

integration(
  "handle callback emits a PDS identity event after bidirectional resolution",
  async (t) => {
    const handle = `i-${randomBytes(4).toString("hex")}.entryway.atmosbox.test`;
    const { event } = await watchIdentity(t, handle);
    // Observe both failures together so a failed callback cannot leave an unhandled timeout.
    await Promise.all([
      event,
      (async () => {
        const response = await updateHandleAtPds(handle);
        assert.equal(response.status, 200, await response.clone().text());
      })(),
    ]);
    const doc = await fetch(`${config.plcUrl}/${account.did}`).then((r) =>
      r.json(),
    );
    assert.ok(doc.alsoKnownAs.includes(`at://${handle}`));
    assert.equal(
      await fetch(`https://${handle}/.well-known/atproto-did`).then((r) =>
        r.text(),
      ),
      account.did,
    );
    const session = await request(sessionUrl(), await access());
    assert.equal((await session.json()).handle, handle);
  },
);

integration(
  "a user's own domain becomes the handle through the stock PDS",
  async (t) => {
    const { resolveTxt } = await import("node:dns/promises");
    // The sandbox zone names did:plc:<id> for <id>.own-domain.test.
    const id = account.did.slice("did:plc:".length);
    const domain = `${id}.own-domain.test`;
    const asked = `_atproto.${domain}`;
    // A broken zone must not look like a broken product.
    const deadline = Date.now() + 10000;
    let records = [];
    while (Date.now() < deadline) {
      records = await resolveTxt(asked).catch(() => []);
      if (records.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.deepEqual(records, [[`did=${account.did}`]]);
    const operations = async () =>
      (await fetch(`${config.plcUrl}/${account.did}/log`).then((r) => r.json()))
        .length;
    const before = await operations();

    // A domain that names another DID is refused and publishes nothing.
    const refused = await updateHandleAtPds(
      "aaaaaaaaaaaaaaaaaaaaaaaa.own-domain.test",
    );
    assert.equal(refused.status, 400, await refused.clone().text());
    assert.equal(await operations(), before);

    const { event } = await watchIdentity(t, domain);
    await Promise.all([
      event,
      (async () => {
        const response = await updateHandleAtPds(domain.toUpperCase());
        assert.equal(response.status, 200, await response.clone().text());
      })(),
    ]);
    assert.equal(await operations(), before + 1);
    const described = await fetch(
      endpoint(pds.url, `com.atproto.repo.describeRepo?repo=${account.did}`),
    ).then((r) => r.json());
    assert.equal(described.handle, domain);
    const resolved = await fetch(
      endpoint(
        config.issuer,
        `com.atproto.identity.resolveHandle?handle=${domain}`,
      ),
    ).then((r) => r.json());
    assert.equal(resolved.did, account.did);

    const hosted = `o-${randomBytes(4).toString("hex")}.entryway.atmosbox.test`;
    const back = await updateHandleAtPds(hosted);
    assert.equal(back.status, 200, await back.clone().text());
    const gone = await fetch(
      endpoint(
        config.issuer,
        `com.atproto.identity.resolveHandle?handle=${domain}`,
      ),
    );
    assert.equal(gone.status, 400);
    assert.equal((await gone.json()).error, "HandleNotFound");
  },
);

integration("PDS admin callbacks reject an incorrect credential", async () => {
  const response = await fetch(
    endpoint(pds.url, "com.atproto.admin.updateAccountHandle"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from("admin:incorrect").toString("base64")}`,
      },
      body: JSON.stringify({ did: account.did, handle: account.handle }),
    },
  );
  assert.equal(response.status, 401);
});

integration(
  "the ingress adds CORS to /xrpc and the well-known handle route only",
  async () => {
    const origin = "https://client.example.test";
    const header = (response, name) => response.headers.get(name);
    const arrivalHeaders =
      "content-type,entryway-arrival-code,authorization,dpop";
    for (const path of [
      "/xrpc/com.atproto.server.createAccount",
      "/.well-known/atproto-did",
    ]) {
      const preflight = await fetch(new URL(path, config.issuer), {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers": arrivalHeaders,
        },
      });
      assert.equal(preflight.status, 204, `${path} preflight`);
      assert.equal(header(preflight, "access-control-allow-origin"), "*");
      assert.equal(
        header(preflight, "access-control-allow-headers"),
        arrivalHeaders,
      );
      assert.equal(header(preflight, "access-control-max-age"), "86400");
      assert.equal(header(preflight, "access-control-allow-credentials"), null);
    }
    const xrpc = await fetch(
      new URL("/xrpc/com.atproto.server.describeServer", config.issuer),
      { headers: { origin } },
    );
    assert.equal(xrpc.status, 200);
    assert.equal(header(xrpc, "access-control-allow-origin"), "*");
    assert.equal(
      header(xrpc, "access-control-expose-headers"),
      "DPoP-Nonce, WWW-Authenticate, Retry-After",
    );
    const wellKnown = await fetch(
      new URL("/.well-known/atproto-did", config.issuer),
      { headers: { origin }, redirect: "manual" },
    );
    assert.equal(header(wellKnown, "access-control-allow-origin"), "*");
    for (const response of [
      await fetch(new URL("/oauth/jwks", config.issuer), {
        headers: { origin },
      }),
      await fetch(new URL("/oauth/par", config.issuer), {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type,dpop",
        },
      }),
    ]) {
      const value = header(response, "access-control-allow-origin");
      assert.ok(value, `${response.url} allow-origin`);
      assert.equal(
        value.includes(","),
        false,
        `${response.url} single allow-origin`,
      );
    }
    for (const path of ["/incoming", "/login"]) {
      const page = await fetch(new URL(path, config.issuer), {
        headers: { origin },
        redirect: "manual",
      });
      assert.equal(header(page, "access-control-allow-origin"), null, path);
      assert.equal(header(page, "access-control-expose-headers"), null, path);
    }
  },
);

integration(
  "a delegated admin key works for its PDS only, until it is revoked",
  async () => {
    const basic = (password) =>
      `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
    const call = async (origin, password, method, { body, ...query } = {}) => {
      const url = new URL(endpoint(origin, method));
      for (const [name, value] of Object.entries(query))
        url.searchParams.set(name, value);
      const response = await fetch(url, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: basic(password),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body && JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const asAdministrator = async (method, body) => {
      const answer = await call(
        config.issuer,
        config.adminPassword,
        `org.hypercerts.entryway.admin.${method}`,
        { body },
      );
      assert.equal(answer.status, 200, answer.body.message);
      return answer.body;
    };
    // Accounts of the browser tests, and not the one of the tests above.
    const { accounts } = await asAdministrator("listAccounts?limit=100");
    const activeOn = (hostId) =>
      accounts.find(
        ({ did, ...found }) =>
          did !== account.did &&
          found.hostId === hostId &&
          found.status === "active" &&
          found.attention.length === 0,
      );
    const [here, elsewhere] = config.pds.map(({ id }) => activeOn(id));
    assert.ok(here && elsewhere, "Run browser tests first");

    const { key, secret } = await asAdministrator("createAdminKey", {
      hostId: here.hostId,
      label: "Live contract",
      preset: "moderation",
      expiresAt: Date.now() + 10 * 60_000,
    });
    const setTakedown = ({ did }, applied) =>
      call(config.issuer, secret, "com.atproto.admin.updateSubjectStatus", {
        body: {
          subject: { $type: "com.atproto.admin.defs#repoRef", did },
          takedown: { applied },
        },
      });
    const host = config.pds.find(({ id }) => id === here.hostId);
    const statusAtPds = async () => {
      const { status, body } = await call(
        host.url,
        host.adminPassword,
        "com.atproto.admin.getSubjectStatus",
        { did: here.did },
      );
      assert.equal(status, 200);
      return body.takedown.applied;
    };
    try {
      assert.equal(await statusAtPds(), false);
      const taken = await setTakedown(here, true);
      assert.equal(taken.status, 200, taken.body.message);
      assert.equal(await statusAtPds(), true);

      const refused = await setTakedown(elsewhere, true);
      assert.deepEqual(
        [refused.status, refused.body.error],
        [403, "Forbidden"],
      );
      // The PDS itself knows no key.
      const direct = await call(
        host.url,
        secret,
        "com.atproto.admin.getSubjectStatus",
        { did: here.did },
      );
      assert.equal(direct.status, 401);
      assert.equal((await setTakedown(here, false)).status, 200);
      assert.equal(await statusAtPds(), false);
    } finally {
      await asAdministrator("revokeAdminKey", { keyId: key.id });
    }
    const ended = await setTakedown(here, true);
    assert.deepEqual([ended.status, ended.body.error], [401, "AuthRequired"]);
    assert.equal(await statusAtPds(), false);

    // The methods that Entryway answers from its own data and the PDS's.
    const reader = await asAdministrator("createAdminKey", {
      hostId: here.hostId,
      label: "Live contract, accounts and invites",
      capabilities: ["/atproto/admin/read", "/atproto/admin/invite"],
      expiresAt: Date.now() + 10 * 60_000,
    });
    const ask = (name, options) =>
      call(config.issuer, reader.secret, `com.atproto.${name}`, options);
    let code;
    try {
      const atPds = await call(
        host.url,
        host.adminPassword,
        "com.atproto.admin.getAccountInfo",
        { did: here.did },
      );
      const info = await ask("admin.getAccountInfo", { did: here.did });
      assert.equal(info.status, 200, info.body.message);
      assert.equal(info.body.email, here.email);
      assert.equal(info.body.handle, here.handle);
      assert.ok(Date.parse(atPds.body.indexedAt));
      assert.equal(info.body.indexedAt, atPds.body.indexedAt);
      assert.equal(info.body.emailConfirmed, here.emailConfirmed);
      const found = await ask("admin.searchAccounts", { email: here.email });
      assert.deepEqual(
        found.body.accounts.map(({ did }) => did),
        [here.did],
      );
      const several = await ask("admin.getAccountInfos", { dids: here.did });
      assert.deepEqual(
        several.body.infos.map(({ did }) => did),
        [here.did],
      );

      const created = await ask("server.createInviteCodes", {
        body: { codeCount: 1, useCount: 1, forAccounts: [here.did] },
      });
      assert.equal(created.status, 200, created.body.message);
      [code] = created.body.codes[0].codes;
      const listed = await ask("admin.getInviteCodes", { limit: 500 });
      assert.equal(
        listed.body.codes.find((invite) => invite.code === code).hostId,
        here.hostId,
      );

      const { did } = elsewhere;
      for (const [name, options] of [
        ["admin.getAccountInfo", { did }],
        ["admin.disableAccountInvites", { body: { account: did } }],
        [
          "server.createInviteCodes",
          { body: { codeCount: 1, useCount: 1, forAccounts: [did] } },
        ],
      ]) {
        const { status, body } = await ask(name, options);
        assert.deepEqual([status, body.error], [403, "Forbidden"], name);
      }
      const none = await ask("admin.getAccountInfos", { dids: did });
      assert.deepEqual([none.status, none.body], [200, { infos: [] }]);
    } finally {
      if (code)
        await ask("admin.disableInviteCodes", { body: { codes: [code] } });
      await asAdministrator("revokeAdminKey", { keyId: reader.key.id });
    }
  },
);

integration(
  "a delegate of an admin key for a did:key reads one PDS and nothing more, until the key is revoked",
  async () => {
    const { newDelegate, openGrant } =
      await import("../support/ucan-client.mjs");
    const send = async (nsid, authorization, { body, query = {} }) => {
      const url = new URL(endpoint(config.issuer, nsid));
      url.search = new URLSearchParams(query);
      const response = await fetch(url, {
        method: body ? "POST" : "GET",
        headers: {
          authorization,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body && JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const asAdministrator = async (method, request) => {
      const credentials = Buffer.from(`admin:${config.adminPassword}`);
      const answer = await send(
        `org.hypercerts.entryway.admin.${method}`,
        `Basic ${credentials.toString("base64")}`,
        request,
      );
      assert.equal(answer.status, 200, answer.body.message);
      return answer.body;
    };
    const { accounts } = await asAdministrator("listAccounts", {
      query: { limit: 100 },
    });
    const activeOn = (hostId) =>
      accounts.find(
        ({ did, ...found }) =>
          did !== account.did &&
          found.hostId === hostId &&
          found.status === "active" &&
          found.attention.length === 0,
      );
    const [here, elsewhere] = config.pds.map(({ id }) => activeOn(id));
    assert.ok(here && elsewhere, "Run browser tests first");

    const delegate = await newDelegate();
    const created = await asAdministrator("createAdminKey", {
      body: {
        hostId: here.hostId,
        label: "Live contract, UCAN",
        preset: "full",
        expiresAt: Date.now() + 10 * 60_000,
        audienceDid: delegate.did,
      },
    });
    const holder = await openGrant(delegate, created);
    const reader = await holder.delegate(await newDelegate(), {
      cmd: "/atproto/admin/read",
    });
    const read = async (did) => {
      const query = { did };
      const authorization = await reader.authorize({
        command: "/atproto/admin/read/get-account-info",
        input: query,
      });
      return () =>
        send("com.atproto.admin.getAccountInfo", authorization, { query });
    };
    const [{ id: keyId }] = created.keys;
    try {
      const readHere = await read(here.did);
      const info = await readHere();
      assert.equal(info.status, 200, info.body.message);
      assert.equal(info.body.email, here.email);
      const repeated = await readHere();
      assert.deepEqual(
        [repeated.status, repeated.body.error],
        [401, "AuthRequired"],
      );
      assert.equal((await (await read(elsewhere.did))()).status, 403);

      const body = {
        subject: { $type: "com.atproto.admin.defs#repoRef", did: here.did },
        takedown: { applied: true },
      };
      const refused = await send(
        "com.atproto.admin.updateSubjectStatus",
        await reader.authorize({
          command: "/atproto/admin/moderation/update-subject-status",
          input: body,
        }),
        { body },
      );
      assert.deepEqual(
        [refused.status, refused.body.error],
        [403, "Forbidden"],
      );
    } finally {
      await asAdministrator("revokeAdminKey", { body: { keyId } });
    }
    assert.equal((await (await read(here.did))()).status, 401);
  },
);

integration(
  "a delegated admin key takes down records and blobs and reads what a PDS shows its administrator",
  async () => {
    const { readCarWithRoot } = await import("@atproto/repo");
    const asAdmin = (password) => ({
      authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`,
    });
    const post = async (origin, headers, nsid, body) => {
      const response = await fetch(endpoint(origin, nsid), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const get = (origin, headers, nsid, query) =>
      fetch(`${endpoint(origin, nsid)}?${new URLSearchParams(query)}`, {
        headers,
        redirect: "manual",
      });
    const asAdministrator = async (method, body) => {
      const answer = await post(
        config.issuer,
        asAdmin(config.adminPassword),
        `org.hypercerts.entryway.admin.${method}`,
        body,
      );
      assert.equal(answer.status, 200, answer.body.message);
      return answer.body;
    };
    const listed = await get(
      config.issuer,
      asAdmin(config.adminPassword),
      "org.hypercerts.entryway.admin.listAccounts",
      { limit: 100 },
    );
    const { accounts } = await listed.json();
    const activeOn = (hostId) =>
      accounts.find(
        ({ did, ...found }) =>
          did !== account.did &&
          found.hostId === hostId &&
          found.status === "active" &&
          found.attention.length === 0,
      );
    const [{ did }, elsewhere] = config.pds.map(({ id }) => activeOn(id));
    const [host] = config.pds;

    // Public content of the account: a page as a blob, and a record with it.
    const token = await access({ sub: did, aud: host.did });
    const page = "<script>document.title = 'chosen by a user'</script>";
    const upload = endpoint(host.url, "com.atproto.repo.uploadBlob");
    const send = async () =>
      fetch(upload, {
        method: "POST",
        headers: {
          authorization: `DPoP ${token}`,
          dpop: await proof(upload, token, "POST"),
          "content-type": "text/html",
        },
        body: page,
      });
    let uploaded = await send();
    nonces.set(host.url, uploaded.headers.get("dpop-nonce"));
    if (uploaded.status === 401) uploaded = await send();
    assert.equal(uploaded.status, 200, await uploaded.clone().text());
    const { blob } = await uploaded.json();
    const collection = "org.hypercerts.spike.note";
    const written = await request(
      endpoint(host.url, "com.atproto.repo.createRecord"),
      token,
      {
        method: "POST",
        body: {
          repo: did,
          collection,
          validate: false,
          record: { $type: collection, text: "Content", attachment: blob },
        },
      },
    );
    assert.equal(written.status, 200, await written.clone().text());
    const { uri, cid } = await written.json();
    const rkey = uri.split("/").at(-1);
    const blobCid = blob.ref.$link;

    const newKey = (preset) =>
      asAdministrator("createAdminKey", {
        hostId: host.id,
        label: `Live contract, ${preset}`,
        preset,
        expiresAt: Date.now() + 10 * 60_000,
      });
    const moderator = await newKey("moderation");
    const reader = await newKey("read");
    const setTakedown = (subject, takedown) =>
      post(
        config.issuer,
        asAdmin(moderator.secret),
        "com.atproto.admin.updateSubjectStatus",
        { subject, takedown },
      );
    const read = (nsid, query) =>
      get(config.issuer, asAdmin(reader.secret), `com.atproto.${nsid}`, query);
    try {
      for (const [subject, status, isPublic] of [
        [
          { $type: "com.atproto.repo.strongRef", uri, cid },
          { uri },
          () =>
            get(host.url, {}, "com.atproto.repo.getRecord", {
              repo: did,
              collection,
              rkey,
            }),
        ],
        [
          { $type: "com.atproto.admin.defs#repoBlobRef", did, cid: blobCid },
          { did, blob: blobCid },
          () =>
            get(host.url, {}, "com.atproto.sync.getBlob", {
              did,
              cid: blobCid,
            }),
        ],
      ]) {
        assert.equal((await isPublic()).status, 200);
        for (const takedown of [
          { applied: true, ref: "live-1" },
          { applied: false },
        ]) {
          const answer = { subject, takedown };
          assert.deepEqual(await setTakedown(subject, takedown), {
            status: 200,
            body: answer,
          });
          // What the PDS says to its own password, and Entryway to a key.
          for (const response of [
            await get(
              host.url,
              asAdmin(host.adminPassword),
              "com.atproto.admin.getSubjectStatus",
              status,
            ),
            await read("admin.getSubjectStatus", status),
          ])
            assert.deepEqual(await response.json(), answer);
          assert.equal((await isPublic()).status, takedown.applied ? 400 : 200);
        }
      }
      const absent = await setTakedown(
        { $type: "com.atproto.repo.strongRef", uri: `${uri}x`, cid },
        { applied: true },
      );
      assert.deepEqual([absent.status, absent.body.error], [400, "NotFound"]);

      const direct = await get(host.url, {}, "com.atproto.sync.getBlob", {
        did,
        cid: blobCid,
      });
      const file = await read("sync.getBlob", { did, cid: blobCid });
      assert.equal(file.status, 200);
      assert.equal(await file.text(), page);
      assert.deepEqual(
        [
          "content-type",
          "x-content-type-options",
          "content-security-policy",
          "content-disposition",
          "cache-control",
        ].map((name) => file.headers.get(name)),
        [
          new MIMEType(direct.headers.get("content-type")).toString(),
          "nosniff",
          "default-src 'none'; sandbox",
          "attachment",
          "private, no-store",
        ],
      );
      for (const [nsid, query] of [
        ["sync.getRepo", { did: elsewhere.did }],
        [
          "space.listRecords",
          { repo: elsewhere.did, space: `at:space/${did}/${collection}/main` },
        ],
      ]) {
        const refused = await read(nsid, query);
        assert.equal(refused.status, 403, nsid);
        assert.equal((await refused.json()).error, "Forbidden", nsid);
      }

      const repository = { $type: "com.atproto.admin.defs#repoRef", did };
      const taken = await setTakedown(repository, { applied: true });
      assert.equal(taken.status, 200, taken.body.message);
      try {
        const refused = await get(host.url, {}, "com.atproto.sync.getRepo", {
          did,
        });
        assert.equal((await refused.json()).error, "RepoTakendown");
        const latest = await read("sync.getLatestCommit", { did });
        assert.equal(latest.status, 200);
        const car = await read("sync.getRepo", { did });
        assert.equal(car.status, 200);
        assert.equal(
          car.headers.get("content-type"),
          "application/vnd.ipld.car",
        );
        const { root } = await readCarWithRoot(
          new Uint8Array(await car.arrayBuffer()),
        );
        assert.equal(root.toString(), (await latest.json()).cid);
        const space = `at:space/${did}/${collection}/main`;
        const records = await read("space.listRecords", { repo: did, space });
        assert.deepEqual(
          [records.status, await records.json()],
          [200, { records: [] }],
        );
        const none = await read("space.getRepo", { repo: did, space });
        assert.deepEqual(
          [none.status, (await none.json()).error],
          [400, "RepoNotFound"],
        );
      } finally {
        const restored = await setTakedown(repository, { applied: false });
        assert.equal(restored.status, 200, restored.body.message);
      }
    } finally {
      for (const { key } of [moderator, reader])
        await asAdministrator("revokeAdminKey", { keyId: key.id });
    }
    assert.equal((await read("sync.getRepo", { did })).status, 401);
  },
);

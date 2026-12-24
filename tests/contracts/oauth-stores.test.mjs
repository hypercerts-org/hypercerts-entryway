import {
  seedRegistry,
  registryAccountResources,
} from "../support/registry-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { createApprovedOAuthToken } from "../support/approved-oauth-token.mjs";
import { query } from "../support/database-fixture.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { createOAuthExpiry } from "../../dist/src/database/drizzle/oauth-state-rows.js";

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-oauth-store-"));
  const path = join(directory, "store.sqlite");
  let db = await openDatabase(await testDatabaseConfiguration(path));
  const seeded = await seedRegistry(db, [
    {
      id: "pds1",
      did: "did:web:pds1.entryway.atmosbox.test",
      url: "https://pds1.entryway.atmosbox.test/",
    },
  ]);
  let placement = seeded.placement(db);
  const row = {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    handle: "alice.entryway.atmosbox.test",
    email: "alice@example.com",
    pdsId: "pds1",
    pdsUrl: "https://pds1.entryway.atmosbox.test/",
    pdsRevision: 1,
    status: "active",
  };
  const rows = [row];
  const accounts = {
    ...registryAccountResources(placement),
    get: (id) =>
      rows.find((candidate) =>
        [candidate.did, candidate.handle, candidate.email].includes(id),
      ) ?? null,
  };
  const config = {};
  const fixture = {
    path,
    row,
    rows,
    db,
    store: createOAuthStores(db, accounts, config),
    async reopen() {
      await db.close();
      db = await openDatabase(await testDatabaseConfiguration(path));
      placement = seeded.placement(db);
      Object.assign(accounts, registryAccountResources(placement));
      fixture.db = db;
      fixture.store = createOAuthStores(db, accounts, config);
    },
  };
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return fixture;
}

async function createApprovedToken(f, id, data, refreshToken) {
  const clientId = data.clientId ?? "https://client.example/metadata";
  await f.store.setAuthorizedClient(data.did, clientId, {
    authorizedScopes: ["atproto"],
  });
  await createApprovedOAuthToken(
    f.store,
    id,
    { ...data, clientId },
    refreshToken,
  );
}

test("authorization codes are consumed once across concurrent callers and restart", async (t) => {
  const f = await fixture(t);
  await f.store.createRequest("request", {
    code: "code",
    did: f.row.did,
    deviceId: "device",
    expiresAt: new Date(Date.now() + 60_000),
  });
  const [first, second] = await Promise.all([
    Promise.resolve().then(
      async () => await f.store.consumeRequestCode("code"),
    ),
    Promise.resolve().then(
      async () => await f.store.consumeRequestCode("code"),
    ),
  ]);
  assert.equal([first, second].filter(Boolean).length, 1);
  await f.reopen();
  assert.equal(await f.store.consumeRequestCode("code"), null);
});

test("device-account lookups use indexed DID and device membership without namespace listing", async (t) => {
  const f = await fixture(t);
  const second = {
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
    handle: "bob.entryway.atmosbox.test",
    email: "bob@example.com",
    pdsId: "pds1",
    pdsUrl: "https://pds1.entryway.atmosbox.test/",
    pdsRevision: 1,
    status: "active",
  };
  const third = {
    did: "did:plc:cccccccccccccccccccccccc",
    handle: "carol.entryway.atmosbox.test",
    email: "carol@example.com",
    pdsId: "pds1",
    pdsUrl: "https://pds1.entryway.atmosbox.test/",
    pdsRevision: 1,
    status: "active",
  };
  f.rows.push(second, third);
  for (const deviceId of ["shared-device", "alice-device", "bob-device"]) {
    await f.store.createDevice(deviceId, { lastSeenAt: new Date() });
  }
  await f.store.upsertDeviceAccount("shared-device", f.row.did);
  await f.store.upsertDeviceAccount("shared-device", second.did);
  await f.store.upsertDeviceAccount("alice-device", f.row.did);
  await f.store.upsertDeviceAccount("bob-device", second.did);
  await f.store.upsertDeviceAccount("bob-device", third.did);

  const list = f.db.list;
  let enumerations = 0;
  f.db.list = async (...args) => {
    enumerations++;
    return await list(...args);
  };
  assert.deepEqual(
    (await f.store.listDeviceAccounts({ did: f.row.did })).map(
      ({ deviceId }) => deviceId,
    ),
    ["alice-device", "shared-device"],
  );
  assert.deepEqual(
    (await f.store.listDeviceAccounts({ deviceId: "bob-device" })).map(
      ({ account }) => account.did,
    ),
    [second.did, third.did],
  );
  assert.deepEqual(
    (
      await f.store.listDeviceAccounts({
        did: second.did,
        deviceId: "shared-device",
      })
    ).map(({ account }) => account.did),
    [second.did],
  );
  assert.deepEqual(
    await f.store.listDeviceAccounts({
      did: "did:plc:dddddddddddddddddddddddd",
    }),
    [],
  );
  assert.deepEqual(
    await f.store.listDeviceAccounts({ deviceId: "unknown-device" }),
    [],
  );
  assert.deepEqual(
    await f.store.listDeviceAccounts({
      did: second.did,
      deviceId: "alice-device",
    }),
    [],
  );
  await f.db.set("oauth:device-accounts", `orphan-device/${second.did}`, {
    did: second.did,
    deviceId: "orphan-device",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  assert.deepEqual(
    await f.store.listDeviceAccounts({
      did: second.did,
      deviceId: "orphan-device",
    }),
    [],
  );
  await f.db.delete("oauth:device-accounts", `orphan-device/${second.did}`);
  assert.deepEqual(
    (await f.store.listDeviceAccounts({})).map(
      ({ account, deviceId }) => `${deviceId}/${account.did}`,
    ),
    [
      `alice-device/${f.row.did}`,
      `bob-device/${second.did}`,
      `bob-device/${third.did}`,
      `shared-device/${f.row.did}`,
      `shared-device/${second.did}`,
    ],
  );
  second.status = "deleted";
  assert.deepEqual(await f.store.listDeviceAccounts({ did: second.did }), []);
  second.status = "active";
  assert.equal(enumerations, 0);

  if (f.db.backend === "sqlite") {
    const didPlan = await query(
      f.db,
      "EXPLAIN QUERY PLAN SELECT key FROM key_value_state WHERE namespace='oauth:device-accounts' AND json_extract(value,'$.did')=? ORDER BY key",
      [f.row.did],
    );
    const devicePlan = await query(
      f.db,
      "EXPLAIN QUERY PLAN SELECT key FROM key_value_state WHERE namespace='oauth:device-accounts' AND json_extract(value,'$.deviceId')=? ORDER BY key",
      ["bob-device"],
    );
    assert.match(
      didPlan.map(({ detail }) => detail).join(" "),
      /oauth_device_account_did_idx/,
    );
    assert.match(
      devicePlan.map(({ detail }) => detail).join(" "),
      /oauth_device_account_device_id_idx/,
    );
  } else {
    // Small fixture cardinality favors a scan. Disable that planner path only
    // for this structural index check, on the same physical transaction client.
    await f.db.transact(async () => {
      await query(f.db, "SET LOCAL enable_seqscan = off", [], "run");
      for (const [field, value, index] of [
        ["did", f.row.did, "oauth_device_account_did_idx"],
        ["deviceId", "bob-device", "oauth_device_account_device_id_idx"],
      ]) {
        const plan = await query(
          f.db,
          `EXPLAIN SELECT key FROM key_value_state WHERE namespace='oauth:device-accounts' AND value::jsonb->>'${field}'=? ORDER BY key`,
          [value],
        );
        assert.match(JSON.stringify(plan), new RegExp(index));
      }
    });
  }

  await f.store.removeDeviceAccount("shared-device", f.row.did);
  assert.deepEqual(
    (await f.store.listDeviceAccounts({ deviceId: "shared-device" })).map(
      ({ account }) => account.did,
    ),
    [second.did],
  );
  await f.store.deleteDevice("bob-device");
  assert.deepEqual(
    await f.store.listDeviceAccounts({ deviceId: "bob-device" }),
    [],
  );
  assert.deepEqual(
    (await f.store.listDeviceAccounts({ did: f.row.did })).map(
      ({ deviceId }) => deviceId,
    ),
    ["alice-device"],
  );
  assert.equal(enumerations, 0);
  await f.store.upsertDeviceAccount("alice-device", f.row.did);
  // Fresh schema indexes persist when the same database is reopened.
  await f.reopen();
  assert.equal(f.db.schema.version, 1);
  const indexNames = (
    await query(
      f.db,
      f.db.backend === "sqlite"
        ? "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'oauth_device_account_%_idx'"
        : "SELECT indexname AS name FROM pg_indexes WHERE schemaname=current_schema() AND indexname LIKE 'oauth_device_account_%_idx'",
    )
  ).map(({ name }) => name);
  assert.deepEqual(indexNames.sort(), [
    "oauth_device_account_device_id_idx",
    "oauth_device_account_did_idx",
  ]);
  const restored = await f.store.listDeviceAccounts({ did: f.row.did });
  assert.equal(restored.length, 1);
  assert.ok(restored[0].createdAt instanceof Date);
  assert.ok(restored[0].updatedAt instanceof Date);
  assert.ok(restored[0].deviceData.lastSeenAt instanceof Date);
});

test("provider device sessions preserve Dates and authorized scope Maps after restart", async (t) => {
  const f = await fixture(t);
  await f.store.createDevice("device", {
    sessionId: "session",
    lastSeenAt: new Date(),
    ipAddress: "127.0.0.1",
    userAgent: "test",
  });
  await f.store.upsertDeviceAccount("device", f.row.did);
  await f.store.setAuthorizedClient(
    f.row.did,
    "https://client.example/metadata",
    {
      authorizedScopes: ["atproto"],
    },
  );
  await f.reopen();
  const session = await f.store.getDeviceAccount("device", f.row.did);
  assert.ok(session.updatedAt instanceof Date);
  assert.ok(session.deviceData.lastSeenAt instanceof Date);
  assert.deepEqual(
    session.authorizedClients.get("https://client.example/metadata"),
    {
      authorizedScopes: ["atproto"],
    },
  );
  assert.equal(session.account.pds, "did:web:pds1.entryway.atmosbox.test");
  await f.store.deleteDevice("device");
  assert.deepEqual(await f.store.listDeviceAccounts({ did: f.row.did }), []);
});

test("old refresh tokens point to current family so upstream can revoke a replayed session", async (t) => {
  const f = await fixture(t);
  const data = {
    did: f.row.did,
    code: "code",
    scope: "atproto",
    createdAt: new Date(),
    updatedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  };
  await createApprovedToken(f, "token-1", data, "refresh-1");
  await f.store.rotateToken("token-1", "token-2", "refresh-2", {
    updatedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
    scope: "atproto",
  });
  assert.equal(await f.store.readToken("token-1"), null);
  await f.reopen();
  const replayed = await f.store.findTokenByRefreshToken("refresh-1");
  assert.equal(replayed.id, "token-2");
  assert.equal(replayed.currentRefreshToken, "refresh-2");
  assert.equal((await f.store.findTokenByCode("code")).id, "token-2");
  assert.ok(replayed.data.createdAt instanceof Date);
  await f.store.deleteToken(replayed.id);
  assert.equal(await f.store.findTokenByRefreshToken("refresh-1"), null);
  assert.equal(await f.store.findTokenByRefreshToken("refresh-2"), null);
});

test("a concurrent refresh cannot create a second token family", async (t) => {
  const f = await fixture(t);
  await createApprovedToken(f, "token-1", { did: f.row.did }, "refresh-1");
  await f.store.rotateToken("token-1", "token-2", "refresh-2", {});
  await assert.rejects(
    async () =>
      await f.store.rotateToken("token-1", "token-3", "refresh-3", {}),
    /revoked or refreshed concurrently/,
  );
  assert.equal(await f.store.readToken("token-3"), null);
});

test("DPoP and PKCE replay records survive process restart and expire", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.store.unique("dpop", "nonce", 60_000), true);
  await f.reopen();
  assert.equal(await f.store.unique("dpop", "nonce", 60_000), false);
  assert.equal(await f.store.unique("pkce", "nonce", 60_000), true);
  await f.db.set("oauth:replay", "dpop/nonce", Date.now() - 1);
  assert.equal(await f.store.unique("dpop", "nonce", 60_000), true);
});

test("a replay nonce the database cannot store as a key is still recorded once", async (t) => {
  const f = await fixture(t);
  const longPlain = "y".repeat(600);
  const compressible8k = "x".repeat(8000);
  const midRandom = randomBytes(1875).toString("base64url");
  const bigRandom = randomBytes(6000).toString("base64url");
  const nonces = [
    "plain",
    longPlain,
    "with-\u0000-a",
    "with-\u0000-b",
    "lone-\ud800-surrogate",
    compressible8k,
    midRandom,
    // Distinct oversized incompressible text stays distinct when hashed on
    // PostgreSQL (54000 fallback) and verbatim on SQLite.
    `${bigRandom}a`,
    `${bigRandom}b`,
  ];
  for (const nonce of nonces)
    assert.equal(await f.store.unique("dpop", nonce, 60_000), true, nonce);
  for (const nonce of nonces)
    assert.equal(await f.store.unique("dpop", nonce, 60_000), false, nonce);
  await f.reopen();
  for (const nonce of nonces)
    assert.equal(await f.store.unique("dpop", nonce, 60_000), false, nonce);

  // Every key the previous release could store keeps its plain key in both
  // rollout directions (upgrade, mixed-version serving, and rollback).
  for (const plain of [
    "plain",
    longPlain,
    midRandom,
    compressible8k,
    "lone-\ufffd-surrogate",
  ])
    assert.ok(
      (await f.db.get("oauth:replay", `dpop/${plain}`)) > Date.now(),
      plain,
    );
  if (f.db.backend === "sqlite") {
    for (const sqlitePlain of ["with-\u0000-a", `${bigRandom}a`])
      assert.ok(
        (await f.db.get("oauth:replay", `dpop/${sqlitePlain}`)) > Date.now(),
        sqlitePlain,
      );
  }

  // Legacy plain records written by an older node block replay on upgrade for
  // any key the backend could store, including >2048-byte keys and compressible
  // 8 kB keys, and accept again once expired.
  for (const legacyNonce of [
    "z".repeat(2200),
    randomBytes(1875).toString("base64url"),
    "q".repeat(8000),
  ]) {
    await f.db.set("oauth:replay", `dpop/${legacyNonce}`, Date.now() + 60_000);
    assert.equal(await f.store.unique("dpop", legacyNonce, 60_000), false);
    await f.db.set("oauth:replay", `dpop/${legacyNonce}`, Date.now() - 1);
    assert.equal(await f.store.unique("dpop", legacyNonce, 60_000), true);
    assert.equal(await f.store.unique("dpop", legacyNonce, 60_000), false);
    assert.ok(
      (await f.db.get("oauth:replay", `dpop/${legacyNonce}`)) > Date.now(),
    );
  }

  // Non-54000 storage errors on a >2048-byte key must propagate and be flagged
  // as replay failures rather than falling back to a hashed key.
  const storageError = new Error("storage unavailable");
  const originalSet = f.db.set.bind(f.db);
  f.db.set = async (namespace, ...rest) => {
    if (namespace === "oauth:replay") throw storageError;
    return originalSet(namespace, ...rest);
  };
  try {
    await assert.rejects(
      () => f.store.unique("dpop", "w".repeat(2500), 60_000),
      (error) => error === storageError && f.store.isReplayFailure(error),
    );
  } finally {
    f.db.set = originalSet;
  }
});

test("readToken and getDeviceAccount rethrow storage failures instead of returning null", async (t) => {
  const f = await fixture(t);
  await createApprovedToken(f, "token-1", { did: f.row.did }, "refresh-1");
  await f.store.createDevice("device-1", { lastSeenAt: new Date() });
  await f.store.upsertDeviceAccount("device-1", f.row.did);

  const storageError = new Error("storage unavailable");
  const originalTransact = f.db.transact.bind(f.db);
  f.db.transact = async () => {
    throw storageError;
  };
  try {
    await assert.rejects(
      () => f.store.readToken("token-1"),
      (error) => error === storageError,
    );
    await assert.rejects(
      () => f.store.getDeviceAccount("device-1", f.row.did),
      (error) => error === storageError,
    );
  } finally {
    f.db.transact = originalTransact;
  }
  assert.ok(await f.store.readToken("token-1"));
  assert.ok(await f.store.getDeviceAccount("device-1", f.row.did));
});

test("historical token IDs persist only for family revocation across restart", async (t) => {
  const f = await fixture(t);
  await createApprovedToken(
    f,
    "original",
    { did: f.row.did },
    "refresh-original",
  );
  await createApprovedToken(
    f,
    "unrelated",
    { did: f.row.did },
    "refresh-unrelated",
  );
  await f.store.rotateToken("original", "middle", "refresh-middle", {});
  await f.reopen();
  await f.store.rotateToken("middle", "latest", "refresh-latest", {});
  await f.reopen();
  assert.equal(await f.store.readToken("original"), null);
  assert.equal(await f.store.readToken("middle"), null);
  assert.equal((await f.store.readToken("latest")).id, "latest");
  await f.store.deleteToken("original");
  assert.equal(await f.store.readToken("latest"), null);
  for (const refresh of [
    "refresh-original",
    "refresh-middle",
    "refresh-latest",
  ])
    assert.equal(await f.store.findTokenByRefreshToken(refresh), null);
  assert.deepEqual(await f.db.list("oauth:token-successors"), []);
  assert.equal((await f.store.readToken("unrelated")).id, "unrelated");
});

for (const prompt of ["none", "hint"]) {
  for (const change of ["revoke", "forget", "forget-and-remember", "extend"]) {
    test(`stock ${prompt} fast path ${change} between selection and code publication`, async (t) => {
      const f = await fixture(t);
      const { OAuthProvider } =
        await import("@atproto/oauth-provider/provider");
      // Exercise the actual fast path; RequestManager is not exported and this
      // deliberate internal import is pinned to oauth-provider 0.22.5.
      const { RequestManager } =
        await import("../../node_modules/@atproto/oauth-provider/dist/request/request-manager.js");
      const clientId = "https://client.example/metadata";
      const requestId = "stock-request";
      const requestUri = `urn:ietf:params:oauth:request_uri:${requestId}`;
      const parameters = {
        scope: "atproto",
        login_hint: f.row.did,
        ...(prompt === "none" ? { prompt: "none" } : {}),
      };
      const client = { id: clientId };
      const deviceId = "stock-device";
      await f.store.createDevice(deviceId, {});
      await f.store.upsertDeviceAccount(deviceId, f.row.did);
      if (change === "extend") {
        const key = `${deviceId}/${f.row.did}`;
        const { membershipId: _membershipId, ...legacyMembership } =
          await f.db.get("oauth:device-accounts", key);
        await f.db.set("oauth:device-accounts", key, legacyMembership);
      }
      await f.store.setAuthorizedClient(f.row.did, clientId, {
        authorizedScopes: ["atproto"],
      });
      await f.store.createRequest(requestId, {
        clientId,
        deviceId,
        parameters,
        expiresAt: new Date(Date.now() + 60_000),
      });
      let release, reached;
      const paused = new Promise((resolve) => {
        reached = resolve;
      });
      const resumed = new Promise((resolve) => {
        release = resolve;
      });
      const requestManager = new RequestManager(f.store, null, null, {}, {});
      const provider = {
        issuer: "https://issuer.example",
        clientManager: { getClient: async () => client },
        processAuthorizationRequest: async () => ({ parameters, requestUri }),
        requestManager,
        checkConsentRequired: OAuthProvider.prototype.checkConsentRequired,
        checkLoginRequired: () => false,
        accountManager: {
          listDeviceAccounts: async (device) => {
            const sessions = await f.store.listDeviceAccounts({
              deviceId: device,
            });
            reached();
            await resumed;
            return sessions;
          },
        },
      };
      const pending = f.store.runAuthorization(clientId, () =>
        OAuthProvider.prototype.authorize.call(
          provider,
          { client_id: clientId, request_uri: requestUri },
          { deviceId, deviceMetadata: {} },
        ),
      );
      await paused;
      if (change === "revoke") {
        assert.equal(
          await f.store.revokeClientGrant(f.row.did, clientId),
          true,
        );
        await f.store.setAuthorizedClient(f.row.did, clientId, {
          authorizedScopes: ["atproto"],
        });
      } else if (change === "forget" || change === "forget-and-remember") {
        assert.equal(
          await f.store.removeDeviceAccount(deviceId, f.row.did),
          true,
        );
        if (change === "forget-and-remember")
          await f.store.upsertDeviceAccount(deviceId, f.row.did);
      } else
        await f.store.setAuthorizedClient(f.row.did, clientId, {
          authorizedScopes: ["atproto", "transition:generic"],
        });
      release();
      if (change === "extend") {
        const result = await pending;
        assert.ok(result.redirect.code);
      } else {
        await assert.rejects(pending, /Authorization is no longer valid/);
        assert.equal(await f.store.readRequest(requestId), null);
      }
    });
  }
}

test("one authorization attempt owns a request across replacement", async (t) => {
  const f = await fixture(t);
  const id = "pending-request";
  const clientId = "https://client.example/metadata";
  const deviceId = "browser";
  await f.store.createRequest(id, {
    clientId,
    deviceId: null,
    did: null,
    code: null,
    expiresAt: new Date(Date.now() + 60_000),
    parameters: {},
  });
  const peek = async () => (await f.store.readRequest(id))?.clientId;
  let release;
  let entered;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const first = f.store.admitAuthorization(
    clientId,
    deviceId,
    peek,
    async (entry) => {
      entered();
      await waiting;
      await assert.rejects(() =>
        f.store.updateRequest(id, { expiresAt: new Date() }),
      );
      await assert.rejects(() => f.store.deleteRequest(id));
      const flow = {
        id: "first",
        clientId,
        deviceId,
        requestRecordId: id,
        requestOwner: entry.owner,
      };
      await f.db.transact(() => f.store.setAuthorizationFlow(flow));
      return flow;
    },
  );
  await started;
  const flow = await f.store.admitAuthorization(
    clientId,
    deviceId,
    peek,
    async (entry) => {
      const winner = {
        id: "winner",
        clientId,
        deviceId,
        requestRecordId: id,
        requestOwner: entry.owner,
      };
      await f.db.transact(async () => {
        await f.db.set("auth-flows", winner.id, winner);
        await f.store.setAuthorizationFlow(winner);
      });
      return winner;
    },
  );
  release();
  await assert.rejects(first, /Authorization attempt is no longer active/);
  assert.deepEqual(
    await f.store.admitAuthorization(clientId, deviceId, peek, () => {
      throw new Error("refresh reran authorization");
    }),
    { flowId: "winner" },
  );
  const replacement = { ...flow, id: "replacement" };
  await f.db.transact(() => f.store.setAuthorizationFlow(replacement, flow.id));
  await assert.rejects(() => f.store.assertAuthorizationFlow(flow));
  await f.store.assertAuthorizationFlow(replacement);
  await assert.rejects(() =>
    f.store.runAuthorizationFlow(flow, () =>
      f.store.updateRequest(id, { code: "stale", did: "did:example:stale" }),
    ),
  );
  await assert.rejects(() =>
    f.store.runAuthorizationFlow(flow, () => f.store.deleteRequest(id)),
  );
  assert.equal((await f.store.readRequest(id)).entryFlowId, replacement.id);
  await f.store.runAuthorizationFlow(replacement, () =>
    f.store.deleteRequest(id),
  );
  assert.equal(await f.store.readRequest(id), null);
});

test("a flow-bound delete refuses a request that already issued its code", async (t) => {
  const f = await fixture(t);
  const clientId = "https://client.example/metadata";
  const deviceId = "browser";
  const peek = (id) => async () => (await f.store.readRequest(id))?.clientId;
  const admit = async (id) =>
    f.store.admitAuthorization(clientId, deviceId, peek(id), async (entry) => {
      const flow = {
        id: `${id}-flow`,
        clientId,
        deviceId,
        requestRecordId: id,
        requestOwner: entry.owner,
      };
      await f.db.transact(() => f.store.setAuthorizationFlow(flow));
      return flow;
    });
  // A pending request keeps the owner's cleanup path: the provider's
  // catch-block delete still removes it.
  const pendingId = "pending-request";
  await f.store.createRequest(pendingId, {
    clientId,
    deviceId: null,
    did: null,
    code: null,
    expiresAt: new Date(Date.now() + 60_000),
    parameters: {},
  });
  const pendingFlow = await admit(pendingId);
  await f.store.runAuthorizationFlow(pendingFlow, () =>
    f.store.deleteRequest(pendingId),
  );
  assert.equal(await f.store.readRequest(pendingId), null);

  // A completed request carries the winner's code. Owner and flow are
  // unchanged after consent, so a late flow-bound delete must not remove it.
  const issuedId = "issued-request";
  await f.store.createRequest(issuedId, {
    clientId,
    deviceId: null,
    did: null,
    code: null,
    expiresAt: new Date(Date.now() + 60_000),
    parameters: {},
  });
  const issuedFlow = await admit(issuedId);
  await f.store.updateRequest(issuedId, {
    code: "winner-code",
    did: f.row.did,
  });
  // The flow-bound delete is refused by returning: the caller's original
  // error survives its catch block, and the winner's code stays untouched.
  await f.store.runAuthorizationFlow(issuedFlow, () =>
    f.store.deleteRequest(issuedId),
  );
  assert.equal((await f.store.readRequest(issuedId)).code, "winner-code");
  // Expiry and consumption cleanup without an entry still deletes it.
  await f.store.deleteRequest(issuedId);
  assert.equal(await f.store.readRequest(issuedId), null);
});

test("failed initial authorization releases its owned reservation", async (t) => {
  const f = await fixture(t);
  const id = "failed-request";
  const clientId = "https://client.example/metadata";
  await f.store.createRequest(id, {
    clientId,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const peek = async () => (await f.store.readRequest(id))?.clientId;
  await assert.rejects(
    () =>
      f.store.admitAuthorization(clientId, "browser", peek, async () => {
        throw new Error("initial failure");
      }),
    /initial failure/,
  );
  assert.equal((await f.store.readRequest(id)).entryOwner, undefined);
});

// A pending request for the admission tests below; `extra` overrides fields.
async function pendingRequest(f, id, extra = {}) {
  await f.store.createRequest(id, {
    clientId: "https://client.example/metadata",
    deviceId: null,
    did: null,
    code: null,
    expiresAt: new Date(Date.now() + 60_000),
    parameters: {
      state: `state-${id}`,
      redirect_uri: "https://client.example/cb",
    },
    ...extra,
  });
}

const admitTo = (f, id, deviceId, operation) =>
  f.store.admitAuthorization(
    "https://client.example/metadata",
    deviceId,
    async () => (await f.store.readRequest(id))?.clientId,
    operation,
  );

test("an expired request reopened by its own browser is deleted and denied with its parameters", async (t) => {
  const f = await fixture(t);
  await pendingRequest(f, "expired-own", {
    deviceId: "browser",
    expiresAt: new Date(Date.now() - 1_000),
  });
  await assert.rejects(
    admitTo(f, "expired-own", "browser", () => {
      throw new Error("expired request reran authorization");
    }),
    (error) => {
      assert.equal(error.error, "access_denied");
      assert.equal(error.parameters.state, "state-expired-own");
      return true;
    },
  );
  assert.equal(await f.store.readRequest("expired-own"), null);
});

test("an expired request is refused to another browser and kept", async (t) => {
  const f = await fixture(t);
  // Never opened by any browser.
  await pendingRequest(f, "expired-unopened", {
    expiresAt: new Date(Date.now() - 1_000),
  });
  // Opened by a different browser.
  await pendingRequest(f, "expired-other", {
    deviceId: "browser",
    expiresAt: new Date(Date.now() - 1_000),
  });
  for (const id of ["expired-unopened", "expired-other"]) {
    await assert.rejects(
      admitTo(f, id, "intruder", () => {
        throw new Error("refused request reran authorization");
      }),
      (error) => {
        assert.match(error.message, /Authorization request is unavailable/);
        assert.equal(error.parameters, undefined);
        return true;
      },
    );
    assert.ok(await f.store.readRequest(id), `${id} is kept`);
  }
});

test("an unexpired request owned by one browser is refused to another and left untouched", async (t) => {
  const f = await fixture(t);
  await pendingRequest(f, "owned");
  const flow = await admitTo(f, "owned", "browser", async (entry) => {
    const created = {
      id: "owned-flow",
      clientId: "https://client.example/metadata",
      deviceId: "browser",
      requestRecordId: "owned",
      requestOwner: entry.owner,
    };
    await f.db.transact(async () => {
      await f.db.set("auth-flows", created.id, created);
      await f.store.setAuthorizationFlow(created);
    });
    return created;
  });
  const before = await f.store.readRequest("owned");
  await assert.rejects(
    admitTo(f, "owned", "intruder", () => {
      throw new Error("another device reran authorization");
    }),
    /belongs to another device/,
  );
  assert.deepEqual(await f.store.readRequest("owned"), before);
  await f.store.assertAuthorizationFlow(flow);
});

test("a request whose bound flow was removed starts a new attempt on the same browser", async (t) => {
  const f = await fixture(t);
  await pendingRequest(f, "dangling");
  const bind = (suffix) => async (entry) => {
    const created = {
      id: `dangling-${suffix}`,
      clientId: "https://client.example/metadata",
      deviceId: "browser",
      requestRecordId: "dangling",
      requestOwner: entry.owner,
    };
    await f.db.transact(async () => {
      await f.db.set("auth-flows", created.id, created);
      await f.store.setAuthorizationFlow(created);
    });
    return created;
  };
  const first = await admitTo(f, "dangling", "browser", bind("first"));
  // A bound flow that still exists resumes without rerunning authorization.
  assert.deepEqual(
    await admitTo(f, "dangling", "browser", () => {
      throw new Error("live flow reran authorization");
    }),
    { flowId: first.id },
  );
  // Revocation removes the flow row but leaves the request bound to it.
  await f.db.delete("auth-flows", first.id);
  const second = await admitTo(f, "dangling", "browser", bind("second"));
  assert.notEqual(second.requestOwner, first.requestOwner);
  await f.store.assertAuthorizationFlow(second);
  await assert.rejects(
    () => f.store.assertAuthorizationFlow(first),
    /no longer active/,
  );
});

test("a failed reservation release keeps the original authorization error", async (t) => {
  const f = await fixture(t);
  await pendingRequest(f, "release-fails");
  const transact = f.db.transact.bind(f.db);
  let calls = 0;
  // The admission claim is the first transaction; fail the release after it.
  f.db.transact = (operation) =>
    ++calls === 2
      ? Promise.reject(new Error("release unavailable"))
      : transact(operation);
  await assert.rejects(
    admitTo(f, "release-fails", "browser", async () => {
      throw new Error("original failure");
    }),
    /original failure/,
  );
  f.db.transact = transact;
  // The same browser reclaims the reservation it could not release.
  const flow = await admitTo(f, "release-fails", "browser", async (entry) => ({
    owner: entry.owner,
  }));
  assert.ok(flow.owner);
});

test("oauth-device-accounts ignores non-string JSON scalars identically across dialects", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  await db.insert("key_value_state", {
    namespace: "oauth:device-accounts",
    key: "dev-num/123",
    value: JSON.stringify({ deviceId: "dev-num", did: 123 }),
  });
  assert.deepEqual(
    await db.deviceAccountMemberships.findKeys({ did: "123" }),
    [],
  );
  assert.equal(
    await db.deviceAccountMemberships.remove("dev-num", "123"),
    false,
  );
});

test("the provider renews a pushed request's inactivity window through the store, and a dead one is removed", async (t) => {
  const f = await fixture(t);
  const { RequestManager } =
    await import("../../node_modules/@atproto/oauth-provider/dist/request/request-manager.js");
  const { AUTHORIZATION_INACTIVITY_TIMEOUT } =
    await import("@atproto/oauth-provider/constants");
  const requestManager = new RequestManager(f.store, null, null, {}, {});
  const clientId = "https://client.example/metadata";
  const requestUri = (id) => `urn:ietf:params:oauth:request_uri:${id}`;

  await f.store.createRequest("live", {
    clientId,
    deviceId: "device",
    did: null,
    code: null,
    parameters: { redirect_uri: "https://client.example/cb" },
    expiresAt: new Date(Date.now() + 1_000),
  });
  const before = Date.now();
  await requestManager.get(requestUri("live"), "device", clientId);
  const renewed = (await f.store.readRequest("live")).expiresAt;
  assert.ok(
    new Date(renewed).getTime() >=
      before + AUTHORIZATION_INACTIVITY_TIMEOUT - 1_000,
  );

  await f.store.createRequest("dead", {
    clientId,
    deviceId: "device",
    did: null,
    code: null,
    parameters: { redirect_uri: "https://client.example/cb" },
    expiresAt: new Date(Date.now() - 1_000),
  });
  await assert.rejects(
    requestManager.get(requestUri("dead"), "device", clientId),
    /This request has expired/,
  );
  assert.equal(await f.store.readRequest("dead"), null);
});

test("a taken-down account has no usable OAuth state and its tokens stop resolving", async (t) => {
  const f = await fixture(t);
  await createApprovedToken(f, "token-1", { did: f.row.did }, "refresh-1");
  assert.ok(await f.store.readToken("token-1"));
  assert.ok(await f.store.findTokenByRefreshToken("refresh-1"));
  assert.ok((await f.store.getAccount(f.row.did)).account);

  f.row.takedownRef = "case-1";
  assert.equal(await f.store.readToken("token-1"), null);
  assert.equal(await f.store.findTokenByRefreshToken("refresh-1"), null);
  await assert.rejects(f.store.getAccount(f.row.did), {
    message: "Unknown account",
  });
  await assert.rejects(
    f.store.setAuthorizedClient(f.row.did, "https://client.example/other", {
      authorizedScopes: ["atproto"],
    }),
    { message: "Unknown account" },
  );

  // Reversing the takedown lets the same token resolve again.
  delete f.row.takedownRef;
  assert.ok(await f.store.readToken("token-1"));
});

test("a code is found without listing requests, and only its own request is consumed", async (t) => {
  const f = await fixture(t);
  const hostile = [
    '"code":"wanted"',
    // PostgreSQL refuses these as jsonb, so they must never be cast.
    "\u0000 \ud800",
  ];
  for (const [index, state] of hostile.entries())
    await pendingRequest(f, `other-${index}`, {
      code: `other-${index}`,
      did: f.row.did,
      parameters: { state, redirect_uri: "https://client.example/cb" },
    });
  await pendingRequest(f, "wanted", { code: "wanted", did: f.row.did });

  const list = f.db.list;
  let enumerations = 0;
  f.db.list = async (...args) => {
    enumerations++;
    return await list(...args);
  };
  const consumed = await f.store.consumeRequestCode("wanted");
  assert.equal(consumed.requestId, "wanted");
  assert.equal(await f.store.consumeRequestCode("unknown"), null);
  assert.equal(enumerations, 0);
  assert.equal(await f.store.readRequest("wanted"), null);
  assert.ok(await f.store.readRequest("other-0"));
  assert.ok(await f.store.readRequest("other-1"));
});

const ago = (ms) => new Date(Date.now() - ms);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

test("clean-up removes only rows past their retention, whatever their text", async (t) => {
  const f = await fixture(t);
  await pendingRequest(f, "live", {
    expiresAt: new Date(Date.now() + MINUTE),
    parameters: {
      state: '"expiresAt":{"$date":"2000-01-01T00:00:00.000Z"}',
      redirect_uri: "https://client.example/cb",
    },
  });
  await pendingRequest(f, "unopened-9m", { expiresAt: ago(9 * MINUTE) });
  await pendingRequest(f, "unopened-11m", {
    expiresAt: ago(11 * MINUTE),
    parameters: {
      state: '\u0000 \ud800 "deviceId":"x"',
      redirect_uri: "https://client.example/cb",
    },
  });
  await pendingRequest(f, "opened-23h", {
    deviceId: "browser",
    expiresAt: ago(23 * HOUR),
  });
  await pendingRequest(f, "opened-25h", {
    deviceId: "browser",
    expiresAt: ago(25 * HOUR),
  });
  await f.db.set("oauth:requests", "entry-only", {
    clientId: "https://client.example/metadata",
    deviceId: null,
    entryDevice: "browser",
    did: null,
    code: null,
    parameters: { redirect_uri: "https://client.example/cb" },
    expiresAt: ago(11 * MINUTE),
  });
  await f.store.unique("dpop", "live", 60_000);
  await f.db.set("oauth:replay", "dpop/lapsed", Date.now() - 11 * MINUTE);
  await f.db.set("oauth:replay", "dpop/recent", Date.now() - 9 * MINUTE);
  for (const [id, age] of [
    ["now", 0],
    ["23h", 23 * HOUR],
    ["25h", 25 * HOUR],
  ])
    await f.db.set("auth-flows", id, { id, createdAt: ago(age) });

  await createOAuthExpiry(f.db)();

  for (const id of ["live", "unopened-9m", "opened-23h", "entry-only"])
    assert.ok(await f.store.readRequest(id), `${id} is kept`);
  for (const id of ["unopened-11m", "opened-25h"])
    assert.equal(await f.store.readRequest(id), null, `${id} is gone`);
  assert.equal(await f.store.unique("dpop", "live", 60_000), false);
  assert.ok(await f.db.get("oauth:replay", "dpop/recent"));
  assert.equal(await f.db.get("oauth:replay", "dpop/lapsed"), null);
  assert.ok(await f.db.get("auth-flows", "now"));
  assert.ok(await f.db.get("auth-flows", "23h"));
  assert.equal(await f.db.get("auth-flows", "25h"), null);
  // The sign-in a browser opened can still return its user to the app.
  await assert.rejects(
    admitTo(f, "opened-23h", "browser", () => {
      throw new Error("expired request reran authorization");
    }),
    (error) => {
      assert.equal(error.error, "access_denied");
      assert.equal(error.parameters.state, "state-opened-23h");
      return true;
    },
  );
});

test("two cleaners work off a backlog without failing or touching live rows", async (t) => {
  const f = await fixture(t);
  await f.db.setMany(
    "oauth:replay",
    Array.from({ length: 1200 }, (_, index) => ({
      key: `dpop/old-${index}`,
      value: Date.now() - HOUR,
    })),
  );
  await f.db.set("oauth:replay", "dpop/live", Date.now() + HOUR);
  const second =
    f.db.backend === "postgresql"
      ? await openDatabase(await testDatabaseConfiguration(f.path))
      : f.db;
  if (second !== f.db) t.after(() => second.close());
  await Promise.all([createOAuthExpiry(f.db)(), createOAuthExpiry(second)()]);
  assert.equal((await f.db.list("oauth:replay")).length, 1);
  assert.ok(await f.db.get("oauth:replay", "dpop/live"));
});

test("listWhereField matches exact JSON string paths across dialects without failing on NUL or lone surrogates", async (t) => {
  const f = await fixture(t);
  await f.db.set("oauth:requests", "sibling-unclean", {
    state: "has\u0000and\ud800",
  });
  await f.db.set("oauth:tokens", "tok-unclean", {
    data: { did: f.row.did, parameters: { state: "has\u0000and\ud800" } },
  });
  await f.db.set("oauth:tokens", "tok-other", {
    data: { did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb" },
  });
  await f.db.set("oauth:tokens", "tok-number", {
    data: { did: 123 },
  });
  await f.db.set("oauth:tokens", "tok-bool", {
    data: { did: true },
  });
  const rows = await f.db.listWhereField(
    "oauth:tokens",
    ["data", "did"],
    f.row.did,
  );
  assert.deepEqual(
    rows.map(({ key }) => key),
    ["tok-unclean"],
  );
  assert.deepEqual(
    await f.db.listWhereField("oauth:tokens", ["data", "did"], "123"),
    [],
  );
  assert.deepEqual(
    await f.db.listWhereField("oauth:tokens", ["data", "did"], "true"),
    [],
  );
});

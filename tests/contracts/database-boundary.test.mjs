import {
  seedRegistry,
  registryAccountResources,
} from "../support/registry-fixture.mjs";
import { createApprovedOAuthToken } from "../support/approved-oauth-token.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  setImmediate as nextTurn,
  setTimeout as sleep,
} from "node:timers/promises";
import pg from "pg";
import {
  openTestDatabase,
  testDatabaseConfiguration,
  verifiedUser,
  query,
} from "../support/database-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import {
  serialize,
  deserialize,
} from "../../dist/src/database/serialization.js";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { createConnectedAppsActions } from "../../dist/src/features/connected-apps/actions.mjs";
import { loadDatabaseConfiguration } from "../../dist/src/config.mjs";
import { eq, sql } from "drizzle-orm";

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
async function fixture(t, independent = false) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-database-boundary-"));
  const path = join(directory, "authority.sqlite");
  const first = await openDatabase(await testDatabaseConfiguration(path));
  let second = first;
  let contenderName;
  if (independent && first.backend === "postgresql") {
    const configuration = await testDatabaseConfiguration(path);
    contenderName = `entryway-race-${randomUUID()}`;
    const url = new URL(configuration.url);
    url.searchParams.set("application_name", contenderName);
    second = await openDatabase({ ...configuration, url: String(url) });
  }
  t.after(async () => {
    if (second !== first) await second.close();
    await first.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { first, second, contenderName };
}

test("database profiles accept both single-node backends and only PostgreSQL multi-node", () => {
  assert.equal(
    loadDatabaseConfiguration({
      DATABASE_BACKEND: "sqlite",
      DEPLOYMENT_MODE: "single-node",
    }).backend,
    "sqlite",
  );
  for (const mode of ["single-node", "multi-node"]) {
    assert.equal(
      loadDatabaseConfiguration({
        DATABASE_BACKEND: "postgresql",
        DEPLOYMENT_MODE: mode,
        DATABASE_URL: "postgresql://host/db",
      }).backend,
      "postgresql",
    );
  }
  for (const env of [
    { DATABASE_BACKEND: "sqlite", DEPLOYMENT_MODE: "multi-node" },
    { DATABASE_BACKEND: "postgresql" },
    { DATABASE_BACKEND: "postgresql", DATABASE_URL: "file:secret" },
    { DATABASE_BACKEND: "sqlite", DATABASE_URL: "postgresql://secret" },
    { DATABASE_BACKEND: "unknown" },
    { DEPLOYMENT_MODE: "unknown" },
  ]) {
    assert.throws(
      () => loadDatabaseConfiguration(env),
      (error) => {
        assert.equal(error.code, "InvalidDatabaseConfiguration");
        assert.doesNotMatch(error.message, /secret/);
        return true;
      },
    );
  }
});

test("DATABASE_POOL_MAX defaults to 10, accepts 2 to 100 and is refused with SQLite", () => {
  const postgresql = (extra) =>
    loadDatabaseConfiguration({
      DATABASE_BACKEND: "postgresql",
      DATABASE_URL: "postgresql://host/db",
      ...extra,
    });
  assert.equal(postgresql({}).poolMax, 10);
  assert.equal(postgresql({ DATABASE_POOL_MAX: "2" }).poolMax, 2);
  assert.equal(postgresql({ DATABASE_POOL_MAX: "100" }).poolMax, 100);
  assert.equal(
    "poolMax" in loadDatabaseConfiguration({ DATABASE_BACKEND: "sqlite" }),
    false,
  );
  const refused = (env, value) =>
    assert.throws(
      () => loadDatabaseConfiguration(env),
      (error) => {
        assert.equal(error.code, "InvalidDatabaseConfiguration");
        if (value) assert.equal(error.message.includes(value), false);
        return true;
      },
    );
  for (const value of ["1", "101", "0", "-3", "2.5", "ten", ""])
    refused(
      {
        DATABASE_BACKEND: "postgresql",
        DATABASE_URL: "postgresql://host/db",
        DATABASE_POOL_MAX: value,
      },
      value,
    );
  refused({ DATABASE_BACKEND: "sqlite", DATABASE_POOL_MAX: "5" }, "5");
});

test("authority-lock limits default to a 15 s lock wait and 30 s statement and idle limits, are bounded, and are refused with SQLite", () => {
  const postgresql = (extra) =>
    loadDatabaseConfiguration({
      DATABASE_BACKEND: "postgresql",
      DATABASE_URL: "postgresql://host/db",
      ...extra,
    });
  const { lockWaitMs, statementTimeoutMs, transactionIdleMs } = postgresql({});
  assert.deepEqual(
    [lockWaitMs, statementTimeoutMs, transactionIdleMs],
    [15_000, 30_000, 30_000],
  );
  const bounds = {
    DATABASE_LOCK_WAIT_MS: ["lockWaitMs", 100, 120_000],
    DATABASE_STATEMENT_TIMEOUT_MS: ["statementTimeoutMs", 1_000, 600_000],
    DATABASE_TRANSACTION_IDLE_MS: ["transactionIdleMs", 1_000, 600_000],
  };
  for (const [name, [field, min, max]] of Object.entries(bounds)) {
    assert.equal(postgresql({ [name]: String(min) })[field], min);
    assert.equal(postgresql({ [name]: String(max) })[field], max);
    for (const value of [String(min - 1), String(max + 1), "2.5", "ten", ""])
      assert.throws(
        () => postgresql({ [name]: value }),
        (error) => error.code === "InvalidDatabaseConfiguration",
        `${name}=${value}`,
      );
    assert.throws(
      () =>
        loadDatabaseConfiguration({
          DATABASE_BACKEND: "sqlite",
          [name]: "5000",
        }),
      (error) => error.code === "InvalidDatabaseConfiguration",
    );
  }
  // The statement limit may be shorter than the lock wait: it never applies
  // to the authority-lock wait itself.
  assert.equal(
    postgresql({
      DATABASE_LOCK_WAIT_MS: "120000",
      DATABASE_STATEMENT_TIMEOUT_MS: "1000",
    }).lockWaitMs,
    120_000,
  );
});

const postgresOnly = {
  skip: process.env.CONTRACT_DATABASE_BACKEND !== "postgresql",
  timeout: 30_000,
};

async function distinctBackends(t, poolMax, queries) {
  const base = await testDatabaseConfiguration();
  const configuration = poolMax === undefined ? base : { ...base, poolMax };
  const db = await openDatabase(configuration);
  t.after(() => db.close());
  const results = await Promise.all(
    Array.from({ length: queries }, () =>
      db.execute(sql`SELECT pg_backend_pid() AS pid, pg_sleep(0.3)`),
    ),
  );
  return new Set(results.map((result) => result.rows[0].pid)).size;
}

test(
  "PostgreSQL pool opens at most poolMax connections",
  postgresOnly,
  async (t) => {
    assert.equal(await distinctBackends(t, 3, 8), 3);
  },
);

test(
  "PostgreSQL pool keeps 10 connections by default",
  postgresOnly,
  async (t) => {
    assert.equal(await distinctBackends(t, undefined, 12), 10);
  },
);

test("provider and application reads share SQLite isolation and rollback; PostgreSQL reads see only committed state", async (t) => {
  const { first: db } = await fixture(t);
  const entered = deferred(),
    release = deferred();
  const id = randomUUID();
  const adapter = db.authenticationAdapter({});
  const transaction = db.transact(async () => {
    await verifiedUser(db, id, "uncommitted@example.com");
    await db.set("contract", "uncommitted", { value: true });
    await db.transact(async () =>
      assert.equal(
        (
          await adapter.findOne({
            model: "user",
            where: [{ field: "id", value: id }],
          })
        ).id,
        id,
      ),
    );
    entered.resolve();
    await release.promise;
    throw Error("forced authority rollback");
  });
  const rejected = assert.rejects(transaction, /forced authority rollback/);
  await entered.promise;
  let providerSettled = false,
    readerSettled = false;
  const provider = adapter
    .findOne({ model: "user", where: [{ field: "id", value: id }] })
    .then((value) => {
      providerSettled = true;
      return value;
    });
  const reader = db.get("contract", "uncommitted").then((value) => {
    readerSettled = true;
    return value;
  });
  if (db.backend === "sqlite") {
    await nextTurn();
    assert.equal(providerSettled, false);
    assert.equal(readerSettled, false);
  } else {
    assert.equal(await provider, null);
    assert.equal(await reader, null);
  }
  release.resolve();
  await rejected;
  assert.equal(await provider, null);
  assert.equal(await reader, null);
});

test(
  "a PostgreSQL authority transaction that waited for the lock reads the holder's commit under a repeatable-read session default",
  {
    skip: (process.env.CONTRACT_DATABASE_BACKEND ?? "sqlite") !== "postgresql",
  },
  async (t) => {
    const configuration = await testDatabaseConfiguration();
    const contenderName = `entryway-isolation-${randomUUID()}`;
    const url = new URL(configuration.url);
    url.searchParams.set("application_name", contenderName);
    url.searchParams.set(
      "options",
      `${url.searchParams.get("options")} -c default_transaction_isolation=repeatable\\ read`,
    );
    const first = await openDatabase(configuration);
    const second = await openDatabase({ ...configuration, url: String(url) });
    t.after(async () => {
      await second.close();
      await first.close();
    });
    assert.equal(
      (await query(second, "SHOW default_transaction_isolation", [], "get"))
        .default_transaction_isolation,
      "repeatable read",
    );
    const entered = deferred(),
      release = deferred();
    let holderPid;
    const holder = first.transact(async () => {
      holderPid = (
        await query(first, "SELECT pg_backend_pid() AS pid", [], "get")
      ).pid;
      entered.resolve();
      await release.promise;
      await first.set("contract", "isolation", { committed: true });
    });
    await entered.promise;
    const waiter = second.transact(async () => ({
      isolation: (await query(second, "SHOW transaction_isolation", [], "get"))
        .transaction_isolation,
      value: await second.get("contract", "isolation"),
    }));
    try {
      let waiting;
      for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
        waiting = await query(
          first,
          "SELECT pid FROM pg_stat_activity WHERE application_name=? AND wait_event='advisory' AND ? = ANY(pg_blocking_pids(pid))",
          [contenderName, holderPid],
          "get",
        );
        if (waiting) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(waiting, "the second transaction must wait for the holder");
    } finally {
      release.resolve();
    }
    await holder;
    assert.deepEqual(await waiter, {
      isolation: "read committed",
      value: { committed: true },
    });
  },
);

test("close rejects new work while admitted transactions drain with nested provider operations", async () => {
  const db = await openTestDatabase();
  const entered = deferred(),
    release = deferred();
  const transaction = db.transact(async () => {
    entered.resolve();
    await release.promise;
    await db.transact(async () => {
      await verifiedUser(db, "draining-user", "draining@example.com");
      assert.equal(
        (
          await db.authenticationAdapter({}).findOne({
            model: "user",
            where: [{ field: "id", value: "draining-user" }],
          })
        ).id,
        "draining-user",
      );
    });
  });
  await entered.promise;
  const closing = db.close();
  await assert.rejects(db.get("contract", "new-admission"), /DatabaseClosed/);
  release.resolve();
  await transaction;
  await closing;
});

test("code, refresh, replay and grant races preserve exactly one consumer and all grants across independent PostgreSQL connections", async (t) => {
  const { first, second, contenderName } = await fixture(t, true);
  assert.equal(first === second, first.backend === "sqlite");
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const seeded = await seedRegistry(first, [
    { id: "pds1", did: "did:web:pds.test", url: "https://pds.test/" },
  ]);
  const accounts = {
    get: async () => ({
      did,
      pdsUrl: "https://pds.test/",
      pdsRevision: 1,
      email: "race@example.com",
      handle: "race.test",
      pdsId: "pds1",
      status: "active",
    }),
  };
  const config = {};
  const stores = [first, second].map((db) =>
    createOAuthStores(
      db,
      { ...accounts, ...registryAccountResources(seeded.placement(db)) },
      config,
    ),
  );
  const observedBackends = [];
  const runTogether = async (operation) => {
    if (first.backend === "postgresql") {
      const entered = deferred(),
        release = deferred();
      let holderPid;
      const left = first.transact(async () => {
        holderPid = (
          await query(first, "SELECT pg_backend_pid() AS pid", [], "get")
        ).pid;
        entered.resolve();
        await release.promise;
        return operation(stores[0], 0);
      });
      await entered.promise;
      let contenderPid, results;
      try {
        // Call the store directly so its own transaction must acquire the lock.
        const right = operation(stores[1], 1);
        results = Promise.allSettled([left, right]);
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          // The unique application name identifies this fixture's second pool;
          // pg_blocking_pids ties its wait to this phase's actual holder.
          const activity = await query(
            first,
            "SELECT pid FROM pg_stat_activity WHERE application_name=? AND wait_event='advisory' AND ? = ANY(pg_blocking_pids(pid))",
            [contenderName, holderPid],
            "get",
          );
          if (activity) {
            contenderPid = activity.pid;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(
          contenderPid,
          "second physical transaction must contend before the first commits",
        );
        assert.notEqual(holderPid, contenderPid);
      } finally {
        release.resolve();
      }
      const settled = await results;
      observedBackends.push(`${holderPid},${contenderPid}`);
      return settled;
    }
    const start = deferred();
    const attempts = stores.map((store, index) =>
      start.promise.then(() => operation(store, index)),
    );
    start.resolve();
    return Promise.allSettled(attempts);
  };
  await stores[0].createRequest("request", {
    code: "one-code",
    did,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const codes = await runTogether((store) =>
    store.consumeRequestCode("one-code"),
  );
  assert.equal(
    codes.filter((result) => result.status === "fulfilled" && result.value)
      .length,
    1,
  );
  assert.equal(
    codes.filter((result) => result.status === "rejected").length,
    0,
  );
  await createApprovedOAuthToken(
    stores[0],
    "original",
    { did, clientId: "client-fixture" },
    "original-refresh",
  );
  const refreshes = await runTogether((store, index) =>
    store.rotateToken(
      "original",
      `replacement-${index}`,
      `refresh-${index}`,
      {},
    ),
  );
  assert.equal(
    refreshes.filter((result) => result.status === "fulfilled").length,
    1,
  );
  const failure = refreshes.find((result) => result.status === "rejected");
  assert.match(failure.reason.message, /revoked or refreshed concurrently/);
  const surviving = await stores[0].findTokenByRefreshToken("original-refresh");
  assert.ok(surviving.id.startsWith("replacement-"));
  assert.equal((await stores[0].listAccountTokens(did)).length, 1);
  const replays = await runTogether((store) =>
    store.unique("dpop", "one-nonce", 60_000),
  );
  assert.equal(
    replays.filter(
      (result) => result.status === "fulfilled" && result.value === true,
    ).length,
    1,
  );
  assert.equal(
    replays.filter(
      (result) => result.status === "fulfilled" && result.value === false,
    ).length,
    1,
  );
  const grants = await runTogether((store, index) =>
    store.setAuthorizedClient(did, `client-${index}`, {
      authorizedScopes: ["atproto"],
    }),
  );
  assert.ok(grants.every((result) => result.status === "fulfilled"));
  assert.deepEqual(
    [...(await stores[0].getAccount(did)).authorizedClients.keys()].sort(),
    ["client-0", "client-1"],
  );
  t.diagnostic(
    `backend=${first.backend}; independent_connections=${first === second ? 1 : 2}; cases=code,refresh,replay,grants; backend_ids=${observedBackends.join(";")}`,
  );
});

test("simultaneous fresh startup serializes schema initialization and preserves its exact identity", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-startup-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configuration = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
    { fresh: true },
  );
  const databases = await Promise.all([
    openDatabase(configuration),
    openDatabase(configuration),
  ]);
  try {
    assert.deepEqual(
      databases.map((db) => db.schema),
      [
        { version: 1, pending: 0 },
        { version: 1, pending: 0 },
      ],
    );
    const marker = await query(
      databases[0],
      "SELECT version,identity FROM schema_identity",
    );
    assert.equal(marker.length, 1);
    assert.match(marker[0].identity, /^[a-f0-9]{64}$/);
    await databases[0].set("startup", "shared", { ready: true });
    assert.deepEqual(await databases[1].get("startup", "shared"), {
      ready: true,
    });
  } finally {
    await Promise.all(databases.map((db) => db.close()));
  }
});

test("nested Date and Map state round trips without changing provider shapes", async (t) => {
  const { first: db } = await fixture(t);
  const date = new Date("2030-01-02T03:04:05.000Z");
  const value = {
    nested: [
      new Map([
        ["scope", { expiresAt: date }],
        ["clients", new Map([["client", [date]]])],
      ]),
    ],
  };
  await db.set("serialization", "nested", value);
  assert.deepEqual(await db.get("serialization", "nested"), value);
});

async function oauthRaceFixture(t) {
  const connections = await fixture(t, true);
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const seeded = await seedRegistry(connections.first, [
    { id: "pds1", did: "did:web:pds.test", url: "https://pds.test/" },
  ]);
  const accounts = {
    get: async () => ({
      did,
      pdsId: "pds1",
      pdsUrl: "https://pds.test/",
      pdsRevision: 1,
      status: "active",
    }),
  };
  const config = {};
  const stores = [connections.first, connections.second].map((db) =>
    createOAuthStores(
      db,
      { ...accounts, ...registryAccountResources(seeded.placement(db)) },
      config,
    ),
  );
  return { ...connections, did, stores };
}

// Hold the first transaction, observe the second waiting on its distinct PG
// backend, then release. SQLite uses its single-connection admission gate.
async function orderedAuthorityRace(
  t,
  { first, second },
  leftOperation,
  rightOperation,
) {
  const entered = deferred(),
    release = deferred();
  const secondPid =
    second.backend === "postgresql"
      ? (await query(second, "SELECT pg_backend_pid() AS pid", [], "get")).pid
      : null;
  let firstPid;
  const left = first.transact(async () => {
    if (first.backend === "postgresql")
      firstPid = (
        await query(first, "SELECT pg_backend_pid() AS pid", [], "get")
      ).pid;
    entered.resolve();
    await release.promise;
    return leftOperation();
  });
  await entered.promise;
  let rightSettled = false;
  const right = rightOperation().finally(() => {
    rightSettled = true;
  });
  const results = Promise.allSettled([left, right]);
  try {
    if (first.backend === "postgresql") {
      assert.notEqual(firstPid, secondPid);
      let waiting = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const row = await query(
          first,
          "SELECT wait_event FROM pg_stat_activity WHERE pid=?",
          [secondPid],
          "get",
        );
        if (row?.wait_event === "advisory") {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(
        waiting,
        true,
        "second physical transaction must wait for the first",
      );
      t.diagnostic(
        `ordered_contention=postgresql; backend_ids=${firstPid},${secondPid}`,
      );
    } else {
      await nextTurn();
      assert.equal(
        rightSettled,
        false,
        "second operation must wait for the SQLite transaction",
      );
    }
  } finally {
    release.resolve();
  }
  return results;
}

for (const firstAction of ["revoke", "rotate"]) {
  test(`token family ${firstAction}-first race cannot leave a successor after revocation`, async (t) => {
    const f = await oauthRaceFixture(t);
    await createApprovedOAuthToken(
      f.stores[0],
      "original",
      { did: f.did, clientId: "client-fixture" },
      "refresh-original",
    );
    await createApprovedOAuthToken(
      f.stores[0],
      "unrelated",
      { did: f.did, clientId: "client-fixture" },
      "refresh-unrelated",
    );
    // This ID can already have been observed by upstream before its later await.
    const observed = await f.stores[1].readToken("original");
    const revoke = (store) => store.deleteToken(observed.id);
    const rotate = (store) =>
      store.rotateToken("original", "successor", "refresh-successor", {});
    const results = await orderedAuthorityRace(
      t,
      f,
      () => (firstAction === "revoke" ? revoke : rotate)(f.stores[0]),
      () => (firstAction === "revoke" ? rotate : revoke)(f.stores[1]),
    );
    assert.equal(results[0].status, "fulfilled");
    if (firstAction === "revoke") {
      assert.equal(results[1].status, "rejected");
      assert.match(
        results[1].reason.message,
        /revoked or refreshed concurrently/,
      );
    } else assert.equal(results[1].status, "fulfilled");
    assert.equal(await f.stores[0].readToken("original"), null);
    assert.equal(await f.stores[0].readToken("successor"), null);
    assert.equal(
      await f.stores[0].findTokenByRefreshToken("refresh-original"),
      null,
    );
    assert.equal(
      await f.stores[0].findTokenByRefreshToken("refresh-successor"),
      null,
    );
    assert.equal((await f.stores[0].readToken("unrelated")).id, "unrelated");
  });
}

test("upstream old-refresh replay revokes a successor rotated after its lookup", async (t) => {
  const f = await oauthRaceFixture(t);
  // Exercise the pinned upstream implementation without changing its methods.
  const { TokenManager } = await import(
    new URL(
      "./token/token-manager.js",
      import.meta.resolve("@atproto/oauth-provider/provider"),
    )
  );
  await createApprovedOAuthToken(
    f.stores[0],
    "original",
    { did: f.did, clientId: "client-fixture" },
    "refresh-original",
  );
  await createApprovedOAuthToken(
    f.stores[0],
    "unrelated",
    { did: f.did, clientId: "client-fixture" },
    "refresh-unrelated",
  );
  await f.stores[0].rotateToken("original", "middle", "refresh-middle", {});
  const entered = deferred(),
    release = deferred();
  const manager = new TokenManager({
    ...f.stores[0],
    async deleteToken(id) {
      assert.equal(
        id,
        "middle",
        "upstream must have looked up the then-current family member",
      );
      entered.resolve();
      await release.promise;
      await f.stores[0].deleteToken(id);
    },
  });
  const replay = assert.rejects(
    manager.consumeRefreshToken("refresh-original"),
    /Refresh token replayed/,
  );
  await entered.promise;
  try {
    await f.stores[1].rotateToken("middle", "latest", "refresh-latest", {});
    assert.equal(await f.stores[1].readToken("original"), null);
    assert.equal(await f.stores[1].readToken("middle"), null);
    assert.equal((await f.stores[1].readToken("latest")).id, "latest");
  } finally {
    release.resolve();
  }
  await replay;
  assert.equal(await f.stores[1].readToken("latest"), null);
  assert.equal(
    await f.stores[1].findTokenByRefreshToken("refresh-latest"),
    null,
  );
  assert.equal((await f.stores[1].readToken("unrelated")).id, "unrelated");
});

test("connected-app session ownership lookup and deletion are atomic with rotation", async (t) => {
  const f = await oauthRaceFixture(t);
  const actions = [f.first, f.second].map((db, index) =>
    createConnectedAppsActions({ db, oauth: { stores: f.stores[index] } }),
  );
  const revoke = (index, did = f.did) =>
    actions[index]["oauth-session-revoke"]({
      account: { did },
      value: () => "original",
    });
  await createApprovedOAuthToken(
    f.stores[0],
    "original",
    { did: f.did, clientId: "client-fixture" },
    "refresh-original",
  );
  await assert.rejects(revoke(0, "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"), {
    status: 404,
  });
  const revokeFirst = await orderedAuthorityRace(
    t,
    f,
    () => revoke(0),
    () =>
      f.stores[1].rotateToken("original", "successor", "refresh-successor", {}),
  );
  assert.equal(revokeFirst[0].status, "fulfilled");
  assert.equal(revokeFirst[1].status, "rejected");
  assert.equal(await f.stores[0].readToken("successor"), null);
  await createApprovedOAuthToken(
    f.stores[0],
    "original",
    { did: f.did, clientId: "client-fixture" },
    "refresh-original",
  );
  const rotateFirst = await orderedAuthorityRace(
    t,
    f,
    () =>
      f.stores[0].rotateToken("original", "successor", "refresh-successor", {}),
    () => revoke(1),
  );
  assert.equal(rotateFirst[0].status, "fulfilled");
  assert.equal(rotateFirst[1].status, "rejected");
  assert.equal(rotateFirst[1].reason.status, 404);
  assert.equal((await f.stores[0].readToken("successor")).id, "successor");
});

test("authorization request deletion and update cannot resurrect a consumed request", async (t) => {
  const f = await oauthRaceFixture(t);
  for (const firstAction of ["delete", "update"]) {
    await f.stores[0].createRequest("request", { code: "code", did: f.did });
    const remove = (store) => store.deleteRequest("request");
    const update = (store) =>
      store.updateRequest("request", { approved: true });
    const results = await orderedAuthorityRace(
      t,
      f,
      () => (firstAction === "delete" ? remove : update)(f.stores[0]),
      () => (firstAction === "delete" ? update : remove)(f.stores[1]),
    );
    assert.equal(results[0].status, "fulfilled");
    if (firstAction === "delete") {
      assert.equal(results[1].status, "rejected");
      assert.match(results[1].reason.message, /Unknown authorization request/);
    } else assert.equal(results[1].status, "fulfilled");
    assert.equal(await f.stores[0].readRequest("request"), null);
    assert.equal(await f.stores[0].consumeRequestCode("code"), null);
  }
});

test("grant revocation fences consumed codes even after fresh approval and preserves other clients and DIDs", async (t) => {
  const f = await oauthRaceFixture(t);
  const [a, b] = f.stores;
  const otherDid = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  for (const [did, client] of [
    [f.did, "client-a"],
    [f.did, "client-b"],
    [otherDid, "client-a"],
  ])
    await a.setAuthorizedClient(did, client, { authorizedScopes: ["atproto"] });
  await createApprovedOAuthToken(
    a,
    "other-client",
    { did: f.did, clientId: "client-b" },
    "other-client-refresh",
  );
  await createApprovedOAuthToken(
    a,
    "other-did",
    { did: otherDid, clientId: "client-a" },
    "other-did-refresh",
  );
  await a.createRequest("old-request", { clientId: "client-a" });
  await a.updateRequest("old-request", { did: f.did, code: "old-code" });
  await a.runExchange(async () => {
    assert.ok(await a.consumeRequestCode("old-code"));
    assert.equal(await b.revokeClientGrant(f.did, "client-a"), true);
    await b.setAuthorizedClient(f.did, "client-a", {
      authorizedScopes: ["atproto"],
    });
    await assert.rejects(
      a.createToken(
        "old",
        { did: f.did, clientId: "client-a", code: "old-code" },
        "old-refresh",
      ),
      /Approval no longer exists/,
    );
  });
  await createApprovedOAuthToken(
    b,
    "fresh",
    { did: f.did, clientId: "client-a" },
    "fresh-refresh",
  );
  assert.ok(await a.findTokenByRefreshToken("fresh-refresh"));
  assert.ok(await a.findTokenByRefreshToken("other-client-refresh"));
  assert.ok(await a.findTokenByRefreshToken("other-did-refresh"));
  await b.revokeAllGrants(f.did);
  assert.equal(await a.findTokenByRefreshToken("fresh-refresh"), null);
  assert.equal(await a.findTokenByRefreshToken("other-client-refresh"), null);
  assert.ok(await a.findTokenByRefreshToken("other-did-refresh"));
});

test("preexisting authorized requests without approval generation fail closed", async (t) => {
  const f = await oauthRaceFixture(t);
  const store = f.stores[0];
  await store.createRequest("legacy", {
    did: f.did,
    clientId: "client",
    code: "legacy-code",
  });
  await store.runExchange(async () => {
    await store.consumeRequestCode("legacy-code");
    await assert.rejects(
      store.createToken(
        "legacy-token",
        { did: f.did, clientId: "client", code: "legacy-code" },
        "legacy-refresh",
      ),
      /Approval no longer exists/,
    );
  });
});

for (const firstAction of ["revoke", "rotate"]) {
  test(`client grant ${firstAction}-first serializes against refresh rotation`, async (t) => {
    const f = await oauthRaceFixture(t);
    await f.stores[0].setAuthorizedClient(f.did, "client-a", {
      authorizedScopes: ["atproto"],
    });
    await createApprovedOAuthToken(
      f.stores[0],
      "family",
      { did: f.did, clientId: "client-a" },
      "refresh",
    );
    const revoke = (store) => store.revokeClientGrant(f.did, "client-a");
    const rotate = (store) =>
      store.rotateToken("family", "successor", "next-refresh", {});
    const result = await orderedAuthorityRace(
      t,
      f,
      () => (firstAction === "revoke" ? revoke : rotate)(f.stores[0]),
      () => (firstAction === "revoke" ? rotate : revoke)(f.stores[1]),
    );
    assert.equal(result[0].status, "fulfilled");
    assert.equal(
      result[1].status,
      firstAction === "revoke" ? "rejected" : "fulfilled",
    );
    assert.equal(
      await f.stores[1].findTokenByRefreshToken("next-refresh"),
      null,
    );
  });
}

test("forgetting one shared-device membership preserves siblings and an already published approval", async (t) => {
  const f = await oauthRaceFixture(t);
  const [a, b] = f.stores;
  const otherDid = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  await a.createDevice("shared", { lastSeenAt: new Date() });
  // This fixture's account lookup returns the same live account for either DID.
  await a.upsertDeviceAccount("shared", f.did);
  await a.upsertDeviceAccount("shared", otherDid);
  await a.createRequest("published", { clientId: "client" });
  await a.updateRequest("published", { did: f.did, code: "published-code" });
  assert.equal(await b.removeDeviceAccount("shared", f.did), true);
  assert.equal(await b.removeDeviceAccount("shared", f.did), false);
  assert.ok(await a.getDeviceAccount("shared", otherDid));
  await a.runExchange(async () => {
    await a.consumeRequestCode("published-code");
    await a.createToken(
      "published-token",
      { did: f.did, clientId: "client", code: "published-code" },
      "published-refresh",
    );
  });
  assert.ok(await b.findTokenByRefreshToken("published-refresh"));
});

for (const kind of ["connected-apps", "account-authority"]) {
  test(`${kind} bulk revocation fences a consumed code across fresh consent`, async (t) => {
    const f = await oauthRaceFixture(t);
    const [first, second] = f.stores;
    const clientId = "client-a";
    await first.setAuthorizedClient(f.did, clientId, {
      authorizedScopes: ["atproto"],
    });
    await first.createRequest("bulk-request", { clientId });
    await first.updateRequest("bulk-request", {
      did: f.did,
      code: "bulk-code",
    });
    await first.runExchange(async () => {
      await first.consumeRequestCode("bulk-code");
      if (kind === "connected-apps") {
        const actions = createConnectedAppsActions({
          db: f.second,
          oauth: { stores: second },
        });
        await actions.revoke({ account: { did: f.did } });
      } else {
        const { createAccountAuthority } =
          await import("../../dist/src/database/drizzle/account-authority.mjs");
        const accounts = {
          get: async () => ({
            did: f.did,
            email: "account@example.test",
            status: "active",
          }),
          storage: { getVerifiedBinding: async () => null },
        };
        await createAccountAuthority({ db: f.second, accounts }).revokeLocal(
          f.did,
        );
      }
      await second.setAuthorizedClient(f.did, clientId, {
        authorizedScopes: ["atproto"],
      });
      await assert.rejects(
        first.createToken(
          "old-bulk",
          { did: f.did, clientId, code: "bulk-code" },
          "old-refresh",
        ),
        /Approval no longer exists/,
      );
    });
    await createApprovedOAuthToken(
      second,
      "fresh-bulk",
      { did: f.did, clientId },
      "fresh-bulk-refresh",
    );
    assert.ok(await first.findTokenByRefreshToken("fresh-bulk-refresh"));
  });
}

test("serialization preserves plain objects with $date, $map, or $object keys", () => {
  for (const input of [
    { $date: "2025-01-01T00:00:00.000Z" },
    { $map: [] },
    { $object: { a: 1 } },
  ]) {
    assert.deepEqual(deserialize(serialize(input)), input);
  }
});

test("deleteStateBefore keeps boolean JSON values when cutoff > 0", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  await db.set("ns", "k-false", { ts: false });
  await db.set("ns", "k-true", { ts: true });
  await db.set("ns", "k-num", { ts: 0 });
  await db.deleteStateBefore("ns", "ts", 2);
  const keys = (await db.list("ns")).map((r) => r.key).sort();
  assert.deepEqual(keys, ["k-false", "k-true"]);
});

test("withOperationFence rejects nested claim with different workerId", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  await assert.rejects(
    async () =>
      db.withOperationFence(
        { operationId: "op1", workerId: "w1", attemptId: "a1", fence: 1 },
        () =>
          db.withOperationFence(
            { operationId: "op1", workerId: "w2", attemptId: "a1", fence: 1 },
            async () => "bad",
          ),
      ),
    (err) => err?.code === "OperationScopeMismatch",
  );
});

test("transact serializes concurrent Promise.all nested savepoints", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  await db.transact(async () => {
    await Promise.all([
      db.transact(async () => db.set("sp", "a", 1)),
      db.transact(async () => db.set("sp", "b", 2)),
    ]);
  });
  assert.equal(await db.get("sp", "a"), 1);
  assert.equal(await db.get("sp", "b"), 2);
});

test("transact rolls back queued later sibling when earlier sibling throws after writing", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  await assert.rejects(
    db.transact(async () => {
      await Promise.all([
        db.transact(async () => {
          await db.set("sp", "a", 1);
          throw new Error("boom");
        }),
        db.transact(async () => {
          await db.set("sp", "b", 2);
        }),
      ]);
    }),
    { message: "boom" },
  );
  assert.equal(await db.get("sp", "a"), null);
  assert.equal(await db.get("sp", "b"), null);
  await db.transact(() => db.set("ok", "k", 1));
  assert.equal(await db.get("ok", "k"), 1);
});

test("transact rolls back queued later sibling when earlier sibling throws before writing", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  await assert.rejects(
    db.transact(async () => {
      await Promise.all([
        db.transact(async () => {
          throw new Error("boom");
        }),
        db.transact(async () => {
          await db.set("sp", "b", 2);
        }),
      ]);
    }),
    { message: "boom" },
  );
  assert.equal(await db.get("sp", "b"), null);
  await db.transact(() => db.set("ok", "k", 1));
  assert.equal(await db.get("ok", "k"), 1);
});

test("transact terminates when thrown error has cyclic .cause", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const err = new Error("cyclic");
  err.cause = err;
  await assert.rejects(
    () =>
      db.transact(async () => {
        throw err;
      }),
    /cyclic/,
  );
});

test("insert writes several rows in one statement; ignoreConflict skips only the rows that exist, and a statement that fails leaves none of its rows", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const row = (key) => ({ namespace: "rows", key, value: "1" });
  const keys = async () =>
    (
      await db.read("key_value_state", {
        where: eq(db.tables.key_value_state.namespace, "rows"),
      })
    )
      .map((stored) => stored.key)
      .sort();
  await db.insert("key_value_state", [row("a"), row("b")]);
  assert.deepEqual(await keys(), ["a", "b"]);
  await db.insert("key_value_state", [row("b"), row("c"), row("d")], {
    ignoreConflict: true,
  });
  assert.deepEqual(await keys(), ["a", "b", "c", "d"]);
  // Without ignoreConflict the duplicate fails the statement, and the row
  // before it in the same statement is not kept.
  await assert.rejects(db.insert("key_value_state", [row("e"), row("a")]));
  assert.deepEqual(await keys(), ["a", "b", "c", "d"]);
  await db.insert("key_value_state", row("e"));
  assert.deepEqual(await keys(), ["a", "b", "c", "d", "e"]);
});

test("countBy counts the selected rows per value as numbers, has no entry for a value without rows, and sees rows of its own transaction", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const state = db.tables.key_value_state;
  const row = (namespace, key, value) => ({ namespace, key, value });
  await db.insert("key_value_state", [
    row("counted", "a", "x"),
    row("counted", "b", "x"),
    row("counted", "c", "y"),
    row("elsewhere", "d", "x"),
  ]);
  const counted = async () =>
    [
      ...(await db.countBy(
        "key_value_state",
        state.value,
        eq(state.namespace, "counted"),
      )),
    ].sort();
  assert.deepEqual(await counted(), [
    ["x", 2],
    ["y", 1],
  ]);
  assert.equal(
    (
      await db.countBy(
        "key_value_state",
        state.value,
        eq(state.namespace, "nothing"),
      )
    ).size,
    0,
  );
  await db.transact(async () => {
    await db.insert("key_value_state", row("counted", "e", "y"));
    assert.deepEqual(await counted(), [
      ["x", 2],
      ["y", 2],
    ]);
  });
});

// Two handles on one schema stand for two nodes; each is told apart in
// pg_stat_activity by its application name.
async function lockNode(t, base, name, options = {}) {
  const url = new URL(base.url);
  url.searchParams.set("application_name", name);
  const db = await openDatabase({ ...base, ...options, url: String(url) });
  t.after(() => db.close());
  return db;
}
/** Holds `db`'s authority lock until `release` is called. */
async function holdAuthorityLock(db) {
  const entered = deferred(),
    released = deferred();
  const holding = db.transact(async () => {
    entered.resolve();
    await released.promise;
  });
  await entered.promise;
  return async () => {
    released.resolve();
    await holding;
  };
}
const advisoryWaiters = async (db, name) =>
  (
    await query(
      db,
      "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE application_name=? AND wait_event='advisory'",
      [name],
      "get",
    )
  ).waiting;
async function eventually(check, message) {
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    if (await check()) return;
    await sleep(10);
  }
  assert.fail(message);
}
test(
  "a PostgreSQL node queues its own authority transactions in memory: one pool client waits on the lock and reads stay served",
  postgresOnly,
  async (t) => {
    const base = await testDatabaseConfiguration();
    const waiterName = `entryway-queue-${randomUUID()}`;
    const holder = await lockNode(t, base, `entryway-holder-${randomUUID()}`);
    const waiter = await lockNode(t, base, waiterName, { poolMax: 2 });
    await holder.set("contract", "served", { value: 1 });
    const release = await holdAuthorityLock(holder);
    const order = [];
    let queued = [];
    try {
      queued = Array.from({ length: 5 }, (_, index) =>
        waiter.transact(async () => {
          order.push(index);
        }),
      );
      await eventually(
        async () => (await advisoryWaiters(holder, waiterName)) === 1,
        "one client of the waiting node must wait on the lock",
      );
      // More authority transactions than pool clients, and a read still
      // finds a free client.
      assert.deepEqual(await waiter.get("contract", "served"), { value: 1 });
      assert.equal(await advisoryWaiters(holder, waiterName), 1);
    } finally {
      await release();
    }
    await Promise.all(queued);
    assert.deepEqual(order, [0, 1, 2, 3, 4]);
  },
);

test(
  "a PostgreSQL authority transaction that cannot get the lock within its budget fails as AuthorityBusy, and so does one queued behind it",
  postgresOnly,
  async (t) => {
    const base = await testDatabaseConfiguration();
    const holder = await lockNode(t, base, `entryway-holder-${randomUUID()}`);
    const waiter = await lockNode(t, base, `entryway-busy-${randomUUID()}`, {
      lockWaitMs: 300,
    });
    const release = await holdAuthorityLock(holder);
    let settled, elapsed;
    try {
      const started = performance.now();
      settled = await Promise.allSettled([
        waiter.transact(async () => "at the lock"),
        waiter.transact(async () => "in the queue"),
      ]);
      elapsed = performance.now() - started;
    } finally {
      await release();
    }
    for (const result of settled) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.code, "AuthorityBusy");
      assert.equal(result.reason.status, 503);
    }
    assert.ok(elapsed >= 250 && elapsed < 3000, `waited ${elapsed} ms`);
    // The node is usable once the lock is free.
    assert.equal(await waiter.transact(async () => "after"), "after");
  },
);

test(
  "a PostgreSQL authority wait longer than the statement limit still gets the lock",
  postgresOnly,
  async (t) => {
    const base = await testDatabaseConfiguration();
    const waiterName = `entryway-long-wait-${randomUUID()}`;
    const holder = await lockNode(t, base, `entryway-holder-${randomUUID()}`);
    const waiter = await lockNode(t, base, waiterName, {
      lockWaitMs: 5000,
      statementTimeoutMs: 400,
    });
    const release = await holdAuthorityLock(holder);
    let attempt;
    try {
      attempt = waiter.transact(() =>
        waiter.set("contract", "after-wait", { committed: true }),
      );
      await eventually(
        async () => (await advisoryWaiters(holder, waiterName)) === 1,
        "the waiter must wait on the lock",
      );
      await sleep(1000);
    } finally {
      await release();
    }
    await attempt;
    assert.deepEqual(await waiter.get("contract", "after-wait"), {
      committed: true,
    });
  },
);

/** A plain session outside the authority lock holding the row lock of
 * key_value_state ('contract', key) until `release` is called. */
async function holdRowLock(t, base, key) {
  const client = new pg.Client({ connectionString: base.url });
  await client.connect();
  t.after(() => client.end());
  await client.query("BEGIN");
  const { rowCount } = await client.query(
    "SELECT 1 FROM key_value_state WHERE namespace = 'contract' AND key = $1 FOR UPDATE",
    [key],
  );
  assert.equal(rowCount, 1);
  return () => client.query("COMMIT");
}

test(
  "the authority-lock budget left over once the lock is held does not cut short a later row-lock wait",
  postgresOnly,
  async (t) => {
    const base = await testDatabaseConfiguration();
    const waiterName = `entryway-row-wait-${randomUUID()}`;
    const holder = await lockNode(t, base, `entryway-holder-${randomUUID()}`);
    const waiter = await lockNode(t, base, waiterName, {
      lockWaitMs: 3000,
      statementTimeoutMs: 10_000,
    });
    await holder.set("contract", "row", { version: 0 });
    const releaseRow = await holdRowLock(t, base, "row");
    const releaseLock = await holdAuthorityLock(holder);
    let attempt;
    try {
      attempt = waiter.transact(() =>
        waiter.set("contract", "row", { version: 1 }),
      );
      await eventually(
        async () => (await advisoryWaiters(holder, waiterName)) === 1,
        "the waiter must wait on the lock",
      );
      // Free the authority lock with about a second of the budget left; the
      // waiter then waits for the row longer than that.
      await sleep(2000);
    } finally {
      await releaseLock();
    }
    await sleep(1600);
    await releaseRow();
    await attempt;
    assert.deepEqual(await waiter.get("contract", "row"), { version: 1 });
  },
);

test(
  "a row-lock wait past the statement limit inside an authority transaction fails as DatabaseStatementTimeout, not AuthorityBusy",
  postgresOnly,
  async (t) => {
    const base = await testDatabaseConfiguration();
    const waiter = await lockNode(
      t,
      base,
      `entryway-row-limit-${randomUUID()}`,
      {
        statementTimeoutMs: 300,
      },
    );
    await waiter.set("contract", "row", { version: 0 });
    const releaseRow = await holdRowLock(t, base, "row");
    try {
      await assert.rejects(
        waiter.transact(() => waiter.set("contract", "row", { version: 1 })),
        (error) => {
          assert.equal(error.code, "DatabaseStatementTimeout");
          return true;
        },
      );
    } finally {
      await releaseRow();
    }
    assert.deepEqual(await waiter.get("contract", "row"), { version: 0 });
  },
);

test(
  "the server ends an authority transaction that stalls between statements, which frees the lock; the stalled caller fails as DatabaseTransactionAborted",
  postgresOnly,
  async (t) => {
    const base = await testDatabaseConfiguration();
    const stalled = await lockNode(
      t,
      base,
      `entryway-stalled-${randomUUID()}`,
      {
        transactionIdleMs: 400,
      },
    );
    const waiter = await lockNode(t, base, `entryway-next-${randomUUID()}`);
    const entered = deferred(),
      resume = deferred();
    const stalling = stalled.transact(async () => {
      entered.resolve();
      await resume.promise;
      await stalled.set("contract", "stalled", { written: true });
    });
    const failed = assert.rejects(stalling, (error) => {
      assert.equal(error.code, "DatabaseTransactionAborted");
      return true;
    });
    await entered.promise;
    const started = performance.now();
    // Resolves only once the server has ended the stalled holder: the holder
    // itself waits for this transaction before it resumes.
    await waiter.transact(async () => {});
    const waited = performance.now() - started;
    assert.ok(waited >= 300 && waited < 5000, `waited ${waited} ms`);
    resume.resolve();
    await failed;
    // Nothing was written, and the node continues on a fresh connection.
    assert.equal(await stalled.get("contract", "stalled"), null);
    assert.equal(await stalled.transact(async () => "next"), "next");
  },
);

test("a snapshot refuses writes and authority transactions; inside a transaction it reads that transaction's view and still refuses writes", async (t) => {
  const { first: db } = await fixture(t);
  await db.set("contract", "existing", { value: 1 });
  const table = db.tables.key_value_state;
  const existing = sql`${table.namespace} = 'contract' AND ${table.key} = 'existing'`;
  const refusals = () => [
    db.transact(async () => {}),
    db.set("contract", "snapshot", { written: true }),
    db.insert("key_value_state", {
      namespace: "contract",
      key: "snapshot-insert",
      value: serialize({ written: true }),
    }),
    db.update("key_value_state", { value: serialize({ value: 2 }) }, existing),
    db.remove("key_value_state", existing),
    db.execute(sql`DELETE FROM key_value_state`, "run"),
  ];
  await db.snapshot(async () => {
    await Promise.all(
      refusals().map((refused) =>
        assert.rejects(refused, /ReadOnlyTransaction/),
      ),
    );
    assert.deepEqual(await db.get("contract", "existing"), { value: 1 });
  });
  assert.equal(await db.get("contract", "snapshot"), null);
  assert.equal(await db.get("contract", "snapshot-insert"), null);
  assert.deepEqual(await db.get("contract", "existing"), { value: 1 });
  await db.transact(async () => {
    await db.set("contract", "own", { uncommitted: true });
    assert.deepEqual(
      await db.snapshot(async () => {
        await assert.rejects(
          db.set("contract", "inline", { written: true }),
          /ReadOnlyTransaction/,
        );
        return db.get("contract", "own");
      }),
      { uncommitted: true },
    );
    // The guard covers the snapshot's work only, not the transaction's.
    await db.set("contract", "after-snapshot", { written: true });
  });
  assert.equal(await db.get("contract", "inline"), null);
  assert.deepEqual(await db.get("contract", "after-snapshot"), {
    written: true,
  });
});

test(
  "closing a PostgreSQL handle runs the authority transactions already queued at its gate and refuses new ones",
  postgresOnly,
  async (t) => {
    const base = await testDatabaseConfiguration();
    const db = await openDatabase(base);
    t.after(() => db.close());
    const observer = await lockNode(t, base, `entryway-close-${randomUUID()}`);
    const entered = deferred(),
      released = deferred();
    const holding = db.transact(async () => {
      entered.resolve();
      await released.promise;
      await db.set("contract", "holder", { committed: true });
    });
    await entered.promise;
    const queued = db.transact(() =>
      db.set("contract", "queued", { committed: true }),
    );
    const closing = db.close();
    await assert.rejects(
      db.transact(async () => {}),
      /DatabaseClosed/,
    );
    released.resolve();
    await holding;
    await queued;
    await closing;
    assert.deepEqual(await observer.get("contract", "holder"), {
      committed: true,
    });
    assert.deepEqual(await observer.get("contract", "queued"), {
      committed: true,
    });
  },
);

test("a snapshot keeps one view while another connection commits a write, and does not block that writer", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-snapshot-"));
  const configuration = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const reader = await openDatabase(configuration);
  const writer = await openDatabase(configuration);
  t.after(async () => {
    await writer.close();
    await reader.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await writer.set("contract", "counter", { value: 1 });
  const opened = deferred(),
    resume = deferred();
  const reading = reader.snapshot(async () => {
    const before = await reader.get("contract", "counter");
    opened.resolve();
    await resume.promise;
    return [before, await reader.get("contract", "counter")];
  });
  await opened.promise;
  try {
    // An authority write commits while the snapshot is open.
    await writer.transact(() =>
      writer.set("contract", "counter", { value: 2 }),
    );
  } finally {
    resume.resolve();
  }
  assert.deepEqual(await reading, [{ value: 1 }, { value: 1 }]);
  assert.deepEqual(await reader.get("contract", "counter"), { value: 2 });
});

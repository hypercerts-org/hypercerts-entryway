import {
  seedRegistry,
  registryAccountResources,
} from "../support/registry-fixture.mjs";
import { openDatabase as openRegistryDatabase } from "../../dist/src/database/connection.js";
import { testDatabaseConfiguration as registryDatabaseConfiguration } from "../support/database-fixture.mjs";
import { query } from "../support/database-fixture.mjs";
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  scrypt,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  decodeJwt,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  SignJWT,
} from "jose";
import {
  ATPROTO_APP_SCRYPT_FORMAT,
  ATPROTO_SCRYPT_FORMAT,
  expectedAtprotoAppSalt,
  matchAtprotoAppPassword,
  verifyAtprotoScryptPassword,
  verifyPassword,
} from "../../dist/src/authentication/password-crypto.mjs";
import {
  listImportedLegacyApps,
  listLegacyApps,
} from "../../dist/src/database/drizzle/legacy-authority.js";
import {
  createLegacy,
  LEGACY_SCOPES,
} from "../../dist/src/oauth/legacy-credentials.mjs";

const rawScrypt = promisify(scrypt);
async function makeAtprotoScryptHash(
  password,
  saltHex = randomBytes(16).toString("hex"),
) {
  const key = await rawScrypt(password, saltHex, 64, { N: 16384, r: 8, p: 1 });
  return `${saltHex}:${key.toString("hex")}`;
}

const PASSWORD = "safely-test-the-password";
async function fixture(t, { persistent = false } = {}) {
  const directory = persistent
    ? mkdtempSync(join(tmpdir(), "entryway-legacy-"))
    : null;
  const path = directory
    ? join(directory, "account-authority.sqlite")
    : ":memory:";
  let db = await openRegistryDatabase(
    await registryDatabaseConfiguration(path),
  );
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const hosts = [
    {
      id: "pds1",
      did: "did:web:pds1.entryway.atmosbox.test",
      url: "https://pds1.entryway.atmosbox.test",
    },
    {
      id: "pds2",
      did: "did:web:pds2.entryway.atmosbox.test",
      url: "https://pds2.entryway.atmosbox.test",
    },
  ];
  const seeded = await seedRegistry(db, hosts);
  let placement = seeded.placement(db);
  const config = {
    issuer: "https://entryway.atmosbox.test",
    serviceDid: "did:web:entryway.atmosbox.test",
    jwtJwk: { ...privateKey.export({ format: "jwk" }), alg: "ES256K" },
  };
  const alice = {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    email: "alice@example.com",
    handle: "alice.entryway.atmosbox.test",
    pdsId: "pds1",
    pdsUrl: new URL(hosts[0].url).toString(),
    pdsRevision: (await seeded.registry.readHost("pds1")).activeRevision,
    status: "active",
  };
  const bob = {
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
    email: "bob@example.com",
    handle: "bob.entryway.atmosbox.test",
    pdsId: "pds2",
    pdsUrl: new URL(hosts[1].url).toString(),
    pdsRevision: (await seeded.registry.readHost("pds2")).activeRevision,
    status: "active",
  };
  const rows = [alice, bob];
  const accounts = {
    ...registryAccountResources(placement),
    registryVerifier: seeded.verifier,
    get(id) {
      return rows.find((row) => [row.did, row.handle].includes(id)) ?? null;
    },
    storage: {
      async listByEmail(email) {
        return rows.filter((row) => row.email === email);
      },
    },
    plcClient: {
      async getDocument(did) {
        return {
          id: did,
          alsoKnownAs: [`at://${(await accounts.get(did)).handle}`],
        };
      },
    },
  };
  let legacy = await createLegacy({ db, config, accounts });
  t.after(async () => {
    await db.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const signingKey = await importJWK(config.jwtJwk, "ES256K");
  const resign = (token, changes = {}, header = {}) =>
    new SignJWT({ ...decodeJwt(token), ...changes })
      .setProtectedHeader({ ...decodeProtectedHeader(token), ...header })
      .sign(signingKey);
  return {
    alice,
    bob,
    accounts,
    config,
    hosts,
    seeded,
    resign,
    get db() {
      return db;
    },
    get legacy() {
      return legacy;
    },
    async reopen() {
      await db.close();
      db = await openRegistryDatabase(
        await registryDatabaseConfiguration(path),
      );
      placement = seeded.placement(db);
      Object.assign(accounts, registryAccountResources(placement));
      legacy = await createLegacy({ db, config, accounts });
    },
  };
}

test("legacy passwords use durable hashes and main-password verification excludes app passwords", async (t) => {
  const { legacy, db, alice } = await fixture(t);
  assert.equal(await legacy.hasPassword(alice.did), false);
  await assert.rejects(legacy.setPassword(alice.did, "short"), {
    error: "InvalidPassword",
  });
  await legacy.setPassword(alice.did, PASSWORD);
  assert.equal(await legacy.hasPassword(alice.did), true);
  assert.equal(await legacy.verifyPassword(alice.did, PASSWORD), true);
  assert.equal(
    await legacy.verifyPassword(alice.did, "incorrect-password"),
    false,
  );
  const app = await legacy.createAppPassword(alice.did, { name: "automation" });
  assert.equal(await legacy.verifyPassword(alice.did, app.password), false);
  assert.match(app.password, /^[a-z]{4}(?:-[a-z]{4}){3}$/);
  const persisted = JSON.stringify(
    await query(db, "SELECT * FROM key_value_state", [], "all"),
  );
  assert.ok(!persisted.includes(PASSWORD));
  assert.ok(!persisted.includes(app.password));
  assert.ok(!persisted.includes(app.password.replaceAll("-", "")));
  assert.ok((await db.get("legacy:passwords", alice.did)).hash);
  assert.deepEqual(await legacy.listAppPasswords(alice.did), {
    passwords: [
      { name: "automation", createdAt: app.createdAt, privileged: false },
    ],
  });
});

test("legacy login emits stock-compatible access and refresh audiences, headers, status and DID document", async (t) => {
  const { legacy, config, hosts, alice, bob } = await fixture(t);
  await legacy.setPassword(alice.did, PASSWORD);
  await legacy.setPassword(bob.did, PASSWORD);
  const session = await legacy.createSession({
    identifier: " ALICE@EXAMPLE.COM ",
    password: PASSWORD,
  });
  const access = decodeJwt(session.accessJwt);
  const refresh = decodeJwt(session.refreshJwt);
  assert.equal(access.aud, hosts[0].did);
  assert.equal(refresh.aud, config.serviceDid);
  assert.equal(access.scope, LEGACY_SCOPES.access);
  assert.equal(refresh.scope, LEGACY_SCOPES.refresh);
  assert.equal(access.exp - access.iat, 300);
  assert.equal(refresh.exp - refresh.iat, 90 * 24 * 60 * 60);
  assert.deepEqual(decodeProtectedHeader(session.accessJwt), {
    typ: "at+jwt",
    alg: "ES256K",
  });
  assert.deepEqual(decodeProtectedHeader(session.refreshJwt), {
    typ: "refresh+jwt",
    alg: "ES256K",
  });
  assert.equal(access.cnf, undefined);
  assert.equal(access.lxm, undefined);
  assert.equal(session.did, alice.did);
  assert.equal(session.emailConfirmed, true);
  assert.equal(session.didDoc.id, alice.did);
  assert.equal(session.active, true);
  assert.equal(session.status, undefined);
  assert.equal(
    (await legacy.verifyAccess(session.accessJwt, { full: true })).account.did,
    alice.did,
  );
  const { d, ...publicJwk } = config.jwtJwk;
  const key = await importJWK(publicJwk, "ES256K");
  await jwtVerify(session.accessJwt, key, {
    algorithms: ["ES256K"],
    typ: "at+jwt",
    audience: hosts[0].did,
  });
  await jwtVerify(session.refreshJwt, key, {
    algorithms: ["ES256K"],
    typ: "refresh+jwt",
    audience: config.serviceDid,
  });
  await assert.rejects(
    jwtVerify(session.accessJwt, key, { audience: hosts[1].did }),
  );
  const other = await legacy.createSession({
    identifier: bob.did,
    password: PASSWORD,
  });
  assert.equal(decodeJwt(other.accessJwt).aud, hosts[1].did);
});

test("app passwords preserve standard/privileged scopes across refresh and cannot become full sessions", async (t) => {
  const { legacy, alice, bob, resign } = await fixture(t);
  const regular = await legacy.createAppPassword(alice.did, {
    name: "regular",
  });
  const privileged = await legacy.createAppPassword(alice.did, {
    name: "chat",
    privileged: true,
  });
  for (const [app, scope] of [
    [regular, LEGACY_SCOPES.app],
    [privileged, LEGACY_SCOPES.privilegedApp],
  ]) {
    const session = await legacy.createSession({
      identifier: alice.handle,
      password: app.password,
    });
    assert.equal(decodeJwt(session.accessJwt).scope, scope);
    assert.equal(
      (await legacy.verifyAccess(session.accessJwt)).appPasswordName,
      app.name,
    );
    await assert.rejects(
      legacy.verifyAccess(session.accessJwt, { full: true }),
      {
        error: "InsufficientScope",
      },
    );
    const refreshed = await legacy.refreshSession(
      `Bearer ${session.refreshJwt}`,
    );
    assert.equal(decodeJwt(refreshed.accessJwt).scope, scope);
    await assert.rejects(
      legacy.verifyAccess(
        await resign(refreshed.accessJwt, { scope: LEGACY_SCOPES.access }),
      ),
      { error: "InvalidToken" },
    );
  }
  await assert.rejects(legacy.authenticate(bob.did, regular.password), {
    error: "AuthenticationRequired",
  });
  await assert.rejects(
    async () =>
      await legacy.createAppPassword(alice.did, {
        name: "regular",
        privileged: true,
      }),
    {
      error: "AppPasswordAlreadyExists",
    },
  );
});

test("refresh rotation is durable and replay revokes only that session family", async (t) => {
  const f = await fixture(t, { persistent: true });
  await f.legacy.setPassword(f.alice.did, PASSWORD);
  const first = await f.legacy.createSession({
    identifier: f.alice.handle,
    password: PASSWORD,
  });
  const independent = await f.legacy.createSession({
    identifier: f.alice.handle,
    password: PASSWORD,
  });
  const replacement = await f.legacy.refreshSession(first.refreshJwt);
  assert.notEqual(replacement.refreshJwt, first.refreshJwt);
  assert.equal(
    decodeJwt(replacement.refreshJwt).sid,
    decodeJwt(first.refreshJwt).sid,
  );
  await f.reopen();
  assert.equal(await f.legacy.verifyPassword(f.alice.did, PASSWORD), true);
  await f.legacy.verifyAccess(replacement.accessJwt);
  await assert.rejects(f.legacy.refreshSession(first.refreshJwt), {
    error: "ExpiredToken",
  });
  await assert.rejects(f.legacy.refreshSession(replacement.refreshJwt), {
    error: "ExpiredToken",
  });
  await assert.rejects(f.legacy.verifyAccess(replacement.accessJwt), {
    error: "ExpiredToken",
  });
  assert.equal(
    (await f.legacy.refreshSession(independent.refreshJwt)).did,
    f.alice.did,
  );
});

test("refresh and logout accept the credential under any casing of the Bearer scheme", async (t) => {
  const f = await fixture(t);
  await f.legacy.setPassword(f.alice.did, PASSWORD);
  const session = await f.legacy.createSession({
    identifier: f.alice.handle,
    password: PASSWORD,
  });
  const refreshed = await f.legacy.refreshSession(
    `bearer ${session.refreshJwt}`,
  );
  assert.equal(refreshed.did, f.alice.did);
  await f.legacy.deleteSession(`BEARER ${refreshed.refreshJwt}`);
  await assert.rejects(f.legacy.refreshSession(refreshed.refreshJwt), {
    error: "ExpiredToken",
  });
  // Another scheme is not a session credential.
  await assert.rejects(f.legacy.refreshSession(`DPoP ${session.refreshJwt}`));
});

test("concurrent refresh consumers cannot fork a usable session family", async (t) => {
  const { legacy, alice } = await fixture(t);
  const session = await legacy.createAccountSession(alice.did);
  const results = await Promise.allSettled([
    legacy.refreshSession(session.refreshJwt),
    legacy.refreshSession(session.refreshJwt),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);
  const issued = results.find((r) => r.status === "fulfilled").value;
  await assert.rejects(legacy.refreshSession(issued.refreshJwt), {
    error: "ExpiredToken",
  });
  assert.equal((await legacy.listSessions(alice.did)).length, 0);
});

test("revoking an app password invalidates its families and recreating its name does not revive them", async (t) => {
  const { legacy, alice } = await fixture(t);
  const first = await legacy.createAppPassword(alice.did, {
    name: "automation",
  });
  const second = await legacy.createAppPassword(alice.did, { name: "other" });
  const a = await legacy.createSession({
    identifier: alice.did,
    password: first.password,
  });
  const b = await legacy.createSession({
    identifier: alice.did,
    password: second.password,
  });
  await legacy.revokeAppPassword(alice.did, first.name);
  await assert.rejects(legacy.authenticate(alice.did, first.password), {
    error: "AuthenticationRequired",
  });
  await assert.rejects(legacy.refreshSession(a.refreshJwt), {
    error: "ExpiredToken",
  });
  await legacy.createAppPassword(alice.did, {
    name: first.name,
    privileged: true,
  });
  await assert.rejects(legacy.verifyAccess(a.accessJwt), {
    error: "ExpiredToken",
  });
  assert.equal((await legacy.refreshSession(b.refreshJwt)).did, alice.did);
  const sessions = await legacy.listSessions(alice.did);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].appPasswordName, second.name);
  // A random family id can contain "Jwt". Check the exposed fields directly.
  assert.deepEqual(Object.keys(sessions[0]).sort(), [
    "appPasswordName",
    "createdAt",
    "expiresAt",
    "id",
    "lastRefreshedAt",
    "scope",
  ]);
});

test("strict token parsing rejects wrong audience, subject, family, typ, proof binding and expiry", async (t) => {
  const { legacy, alice, bob, hosts, resign } = await fixture(t);
  const session = await legacy.createAccountSession(alice.did);
  for (const [changes, header] of [
    [{ aud: hosts[1].did }, {}],
    [{ sub: bob.did }, {}],
    [{ sid: "z".repeat(43) }, {}],
    [{ scope: LEGACY_SCOPES.refresh }, {}],
    [{ cnf: { jkt: "wrong-proof" } }, {}],
    [{ lxm: "com.atproto.server.getSession" }, {}],
    [{ iat: 1, exp: 301 }, {}],
    [{}, { typ: "refresh+jwt" }],
    [{}, { alg: "ES256K", kid: "not-configured" }],
  ])
    await assert.rejects(
      legacy.verifyAccess(await resign(session.accessJwt, changes, header)),
    );
  await assert.rejects(legacy.refreshSession(session.accessJwt), {
    error: "InvalidToken",
  });
  await assert.rejects(legacy.verifyAccess(session.refreshJwt), {
    error: "InvalidToken",
  });
  await assert.rejects(
    legacy.refreshSession(
      await resign(session.refreshJwt, { aud: hosts[0].did }),
    ),
    { error: "InvalidToken" },
  );
  await assert.rejects(
    legacy.refreshSession(await resign(session.refreshJwt, { sub: bob.did })),
    {
      error: "InvalidToken",
    },
  );
  // Malformed or wrong-family presentations must not revoke an unrelated valid grant.
  await legacy.refreshSession(session.refreshJwt);
});

test("logout accepts a signed expired refresh credential and is idempotent, while access tokens cannot log out", async (t) => {
  const { legacy, db, alice, resign } = await fixture(t);
  const session = await legacy.createAccountSession(alice.did);
  await assert.rejects(legacy.deleteSession(session.accessJwt), {
    error: "InvalidToken",
  });
  const payload = decodeJwt(session.refreshJwt);
  const exp = Math.floor(Date.now() / 1000) - 10;
  await db.set("legacy:refresh", payload.jti, {
    ...(await db.get("legacy:refresh", payload.jti)),
    expiresAt: exp,
  });
  await db.set("legacy:sessions", payload.sid, {
    ...(await db.get("legacy:sessions", payload.sid)),
    expiresAt: exp,
  });
  const expired = await resign(session.refreshJwt, { iat: exp - 100, exp });
  await assert.rejects(legacy.refreshSession(expired), {
    error: "ExpiredToken",
  });
  assert.deepEqual(await legacy.deleteSession(`Bearer ${expired}`), {});
  assert.deepEqual(await legacy.deleteSession(expired), {});
  assert.ok((await db.get("legacy:sessions", payload.sid)).revokedAt);
});

test("account status gates login while deactivated sessions remain usable for account reactivation", async (t) => {
  const { legacy, alice } = await fixture(t);
  await legacy.setPassword(alice.did, PASSWORD);
  alice.status = "deactivated";
  await assert.rejects(legacy.authenticate(alice.handle, PASSWORD), {
    error: "AccountUnavailable",
  });
  assert.equal(
    (
      await legacy.authenticate(alice.handle, PASSWORD, {
        allowDeactivated: true,
      })
    ).account.did,
    alice.did,
  );
  const session = await legacy.createSession({
    identifier: alice.handle,
    password: PASSWORD,
  });
  assert.equal(session.status, "deactivated");
  assert.equal(session.active, false);
  assert.equal(
    (await legacy.refreshSession(session.refreshJwt)).status,
    "deactivated",
  );
  alice.status = "deleted";
  await assert.rejects(legacy.verifyAccess(session.accessJwt), {
    error: "AccountUnavailable",
  });
  await assert.rejects(
    legacy.createSession({ identifier: alice.handle, password: PASSWORD }),
    {
      error: "AccountUnavailable",
    },
  );
});

test("auth attempt budget is durable and shared by account identifier aliases", async (t) => {
  const f = await fixture(t, { persistent: true });
  await f.legacy.setPassword(f.alice.did, PASSWORD);
  for (let index = 0; index < 5; index++)
    await assert.rejects(f.legacy.authenticate(f.alice.email, "incorrect"), {
      error: "AuthenticationRequired",
    });
  await f.reopen();
  for (let index = 0; index < 5; index++)
    await assert.rejects(f.legacy.authenticate(f.alice.handle, "incorrect"), {
      error: "AuthenticationRequired",
    });
  await assert.rejects(f.legacy.authenticate(f.alice.did, PASSWORD), {
    status: 429,
    error: "RateLimitExceeded",
  });
});

test("password changes revoke old sessions; recovery revocation clears app credentials; session ownership is enforced", async (t) => {
  const { legacy, alice, bob } = await fixture(t);
  await legacy.setPassword(alice.did, PASSWORD);
  const initial = await legacy.createSession({
    identifier: alice.did,
    password: PASSWORD,
  });
  const app = await legacy.createAppPassword(alice.did, {
    name: "recovery-test",
  });
  await assert.rejects(
    async () =>
      await legacy.revokeSession(bob.did, decodeJwt(initial.accessJwt).sid),
    {
      error: "SessionNotFound",
    },
  );
  await legacy.setPassword(alice.did, "the-new-password-after-change");
  await assert.rejects(legacy.refreshSession(initial.refreshJwt), {
    error: "ExpiredToken",
  });
  assert.equal(await legacy.verifyPassword(alice.did, PASSWORD), false);
  const next = await legacy.createSession({
    identifier: alice.did,
    password: app.password,
  });
  await legacy.revokeAccount(alice.did, { credentials: true });
  assert.equal(await legacy.hasPassword(alice.did), true);
  assert.deepEqual(await legacy.listAppPasswords(alice.did), { passwords: [] });
  await assert.rejects(legacy.refreshSession(next.refreshJwt), {
    error: "ExpiredToken",
  });
  await legacy.removePassword(alice.did);
  assert.equal(await legacy.hasPassword(alice.did), false);
  assert.equal(
    await legacy.verifyPassword(alice.did, "the-new-password-after-change"),
    false,
  );
});

test("password or app-credential changes during session preparation cannot commit a stale login", async (t) => {
  const { legacy, accounts, alice } = await fixture(t);
  await legacy.setPassword(alice.did, PASSWORD);
  let release;
  let entered;
  const reached = new Promise((resolve) => {
    entered = resolve;
  });
  accounts.plcClient.getDocument = () =>
    new Promise((resolve) => {
      release = resolve;
      entered();
    });
  const login = legacy.createSession({
    identifier: alice.did,
    password: PASSWORD,
  });
  await reached;
  await legacy.setPassword(alice.did, "replacement-password-before-commit");
  release({ id: alice.did });
  await assert.rejects(login, { error: "AuthenticationRequired" });
  assert.equal((await legacy.listSessions(alice.did)).length, 0);
});

test("transactional verified-access recheck rejects revocation committed before credential mutation", async (t) => {
  const { db, legacy, alice } = await fixture(t);
  const session = await legacy.createAccountSession(alice.did);
  const authenticated = await legacy.verifyAccess(session.accessJwt, {
    full: true,
  });
  assert.equal(
    (await legacy.assertAccessCurrent(authenticated)).account.did,
    alice.did,
  );
  await assert.rejects(
    async () => await legacy.assertAccessCurrent({ ...authenticated }),
    { error: "InvalidToken" },
  );
  const admitted = Promise.withResolvers();
  const continueHandler = Promise.withResolvers();
  const handler = (async () => {
    admitted.resolve();
    await continueHandler.promise;
    // Match the caller-owned physical transaction used by authenticatedRoute.
    return db.transact(async () => {
      await legacy.assertAccessCurrent(authenticated);
      return legacy.createAppPassword(alice.did, {
        name: "would-survive-reset",
      });
    });
  })();
  const rejected = assert.rejects(handler, { error: "ExpiredToken" });
  await admitted.promise;
  await legacy.revokeAccount(alice.did);
  continueHandler.resolve();
  await rejected;
  assert.deepEqual((await legacy.listAppPasswords(alice.did)).passwords, []);
  const fresh = await legacy.verifyAccess(
    (await legacy.createAccountSession(alice.did)).accessJwt,
  );
  assert.equal(
    (await legacy.assertAccessCurrent(fresh)).account.did,
    alice.did,
  );
});

test("synchronous verified-access recheck still enforces expiry after an awaited authentication", async (t) => {
  const { legacy, alice } = await fixture(t);
  const session = await legacy.createAccountSession(alice.did);
  const authenticated = await legacy.verifyAccess(session.accessJwt);
  const realNow = Date.now;
  try {
    Date.now = () => decodeJwt(session.accessJwt).exp * 1000;
    await assert.rejects(
      async () => await legacy.assertAccessCurrent(authenticated),
      { error: "ExpiredToken" },
    );
  } finally {
    Date.now = realNow;
  }
});

test("registry legacy sessions use only the account's associated PDS and recheck it", async (t) => {
  const f = await fixture(t);
  await f.legacy.setPassword(f.alice.did, PASSWORD);
  const session = await f.legacy.createSession({
    identifier: f.alice.handle,
    password: PASSWORD,
  });
  assert.equal(decodeJwt(session.accessJwt).aud, f.hosts[0].did);
  const mismatched = await f.resign(session.accessJwt, {
    aud: f.hosts[1].did,
  });
  await assert.rejects(f.legacy.verifyAccess(mismatched));
  await assert.rejects(
    f.legacy.arrivalSessions.prepare({ did: f.alice.did, pdsId: "pds2" }),
    { error: "AccountUnavailable" },
  );
  // Missing saved revision is not a routable associated account.
  f.alice.pdsRevision += 1;
  await assert.rejects(f.legacy.verifyAccess(session.accessJwt));
  await assert.rejects(
    f.legacy.createSession({ identifier: f.alice.handle, password: PASSWORD }),
    { error: "AccountUnavailable" },
  );
});

test("revokeAppPassword trims name to match createAppPassword normalization", async (t) => {
  const f = await fixture(t);
  const created = await f.legacy.createAppPassword(f.alice.did, {
    name: "app  ",
  });
  assert.equal(created.name, "app");
  const session = await f.legacy.createSession({
    identifier: f.alice.did,
    password: created.password,
  });
  await f.legacy.revokeAppPassword(f.alice.did, "app  ");
  await assert.rejects(
    () => f.legacy.authenticate(f.alice.did, created.password),
    { error: "AuthenticationRequired" },
  );
  await assert.rejects(() => f.legacy.refreshSession(session.refreshJwt), {
    error: "ExpiredToken",
  });
});

test("imported atproto-scrypt-v1 passwords log in, transparently rehash to Better Auth, and support short, 300..512 char, and NFKC-sensitive UTF-8 passwords", async (t) => {
  const cases = [
    { label: "short (<12 chars)", password: "short6" },
    { label: "long (300 chars)", password: "L".repeat(300) },
    { label: "max (512 chars)", password: "M".repeat(512) },
    {
      label: "NFKC-sensitive UTF-8",
      password: "\ufb01anc\u00e9e-\u2460-\u212b-secret",
      rejectNfkcPreRehash: true,
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      const f = await fixture(t);
      const rawHash = await makeAtprotoScryptHash(scenario.password);
      const initialRevision = `rev-${randomBytes(8).toString("hex")}`;
      const updatedAt = new Date("2026-01-01T00:00:00.000Z");
      await f.db.set("legacy:passwords", f.alice.did, {
        hash: rawHash,
        format: ATPROTO_SCRYPT_FORMAT,
        revision: initialRevision,
        updatedAt,
      });

      assert.equal(await f.legacy.hasPassword(f.alice.did), true);
      if (scenario.rejectNfkcPreRehash) {
        const normalized = scenario.password.normalize("NFKC");
        assert.notEqual(normalized, scenario.password);
        await assert.rejects(
          f.legacy.createSession({
            identifier: f.alice.handle,
            password: normalized,
          }),
          { status: 401, error: "AuthenticationRequired" },
        );
      }
      await assert.rejects(
        f.legacy.createSession({
          identifier: f.alice.handle,
          password: "X".repeat(513),
        }),
        { status: 401, error: "AuthenticationRequired" },
      );

      const first = await f.legacy.createSession({
        identifier: f.alice.handle,
        password: scenario.password,
      });
      assert.equal(first.did, f.alice.did);
      assert.equal(decodeJwt(first.accessJwt).scope, LEGACY_SCOPES.access);

      const rehashed = await f.db.get("legacy:passwords", f.alice.did);
      assert.equal(rehashed.format, undefined);
      assert.equal(rehashed.revision, initialRevision);
      assert.ok(rehashed.upgradedAt instanceof Date);
      assert.notEqual(rehashed.hash, rawHash);
      assert.equal(
        await verifyPassword({
          hash: rehashed.hash,
          password: scenario.password,
        }),
        true,
      );

      const second = await f.legacy.createSession({
        identifier: f.alice.email,
        password: scenario.password,
      });
      assert.equal(second.did, f.alice.did);
      assert.equal(
        await f.legacy.verifyPassword(f.alice.did, scenario.password),
        true,
      );
      assert.equal(
        await f.legacy.verifyPassword(f.alice.did, "wrong-password"),
        false,
      );
    });
  }

  // Native Better Auth credentials without upgradedAt still enforce <= 256 chars.
  const nativeFixture = await fixture(t);
  await nativeFixture.legacy.setPassword(nativeFixture.alice.did, PASSWORD);
  assert.equal(
    await nativeFixture.legacy.verifyPassword(
      nativeFixture.alice.did,
      "L".repeat(300),
    ),
    false,
  );
});

test("concurrent revision change rejects stale atproto-scrypt-v1 login without overwriting the new password", async (t) => {
  // Race 1: revision rotates before atprotoPasswordMatches completes rehash.
  {
    const f = await fixture(t);
    const oldPassword = "legacy-short-pw";
    const newPassword = "replacement-native-password";
    await f.db.set("legacy:passwords", f.alice.did, {
      hash: await makeAtprotoScryptHash(oldPassword),
      format: ATPROTO_SCRYPT_FORMAT,
      revision: "rev-race-1",
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    });

    const originalGet = f.db.get.bind(f.db);
    let reads = 0;
    let enteredResolve;
    let releaseResolve;
    const entered = new Promise((resolve) => {
      enteredResolve = resolve;
    });
    const release = new Promise((resolve) => {
      releaseResolve = resolve;
    });
    f.db.get = async (namespace, key) => {
      if (namespace === "legacy:passwords" && key === f.alice.did) {
        reads += 1;
        if (reads === 2) {
          enteredResolve();
          await release;
        }
      }
      return originalGet(namespace, key);
    };

    const login = f.legacy.createSession({
      identifier: f.alice.did,
      password: oldPassword,
    });
    await entered;
    await f.legacy.setPassword(f.alice.did, newPassword);
    const replacementRecord = await originalGet(
      "legacy:passwords",
      f.alice.did,
    );
    releaseResolve();
    await assert.rejects(login, {
      status: 401,
      error: "AuthenticationRequired",
    });
    assert.deepEqual(
      await originalGet("legacy:passwords", f.alice.did),
      replacementRecord,
    );
    assert.equal(await f.legacy.verifyPassword(f.alice.did, newPassword), true);
    assert.equal((await f.legacy.listSessions(f.alice.did)).length, 0);
  }

  // Race 2: revision rotates during session preparation after rehash.
  {
    const f = await fixture(t);
    const oldPassword = "legacy-race-pw";
    await f.db.set("legacy:passwords", f.alice.did, {
      hash: await makeAtprotoScryptHash(oldPassword),
      format: ATPROTO_SCRYPT_FORMAT,
      revision: "rev-race-2",
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    let release;
    let entered;
    const reached = new Promise((resolve) => {
      entered = resolve;
    });
    f.accounts.plcClient.getDocument = () =>
      new Promise((resolve) => {
        release = resolve;
        entered();
      });
    const login = f.legacy.createSession({
      identifier: f.alice.did,
      password: oldPassword,
    });
    await reached;
    await f.legacy.setPassword(f.alice.did, "replacement-after-rehash");
    release({ id: f.alice.did });
    await assert.rejects(login, {
      status: 401,
      error: "AuthenticationRequired",
    });
    assert.equal((await f.legacy.listSessions(f.alice.did)).length, 0);
  }
});

test("imported atproto-app-scrypt-v1 base32 app passwords log in across hyphenation/casing, list safely, revoke, and clean up on removePassword", async (t) => {
  const f = await fixture(t);
  const appSalt = createHash("sha256")
    .update(f.alice.did, "utf8")
    .digest()
    .subarray(0, 16)
    .toString("hex");
  assert.equal(appSalt, expectedAtprotoAppSalt(f.alice.did));

  const regularPw = "abcd-ef23-gh45-jk67";
  const privilegedPw = "7654-32ab-cdef-ghij";
  const regularCreatedAt = "2026-01-02T00:00:00.000Z";
  const privCreatedAt = "2026-01-03T00:00:00.000Z";
  const regularHash = await makeAtprotoScryptHash(regularPw, appSalt);
  const privHash = await makeAtprotoScryptHash(privilegedPw, appSalt);

  await f.db.set("legacy:passwords", f.alice.did, {
    hash: await makeAtprotoScryptHash("main-password-1"),
    format: ATPROTO_SCRYPT_FORMAT,
    revision: "rev-main",
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  await f.db.set(
    "legacy:apps",
    `atproto-app:${f.alice.did}:${createHash("sha256").update("bot-regular", "utf8").digest("hex")}`,
    {
      id: "imported-app-id-1",
      did: f.alice.did,
      name: "bot-regular",
      createdAt: regularCreatedAt,
      privileged: false,
      format: ATPROTO_APP_SCRYPT_FORMAT,
      hash: regularHash,
    },
  );
  await f.db.set(
    "legacy:apps",
    `atproto-app:${f.alice.did}:${createHash("sha256").update("bot-priv", "utf8").digest("hex")}`,
    {
      id: "imported-app-id-2",
      did: f.alice.did,
      name: "bot-priv",
      createdAt: privCreatedAt,
      privileged: true,
      format: ATPROTO_APP_SCRYPT_FORMAT,
      hash: privHash,
    },
  );

  const listed = await f.legacy.listAppPasswords(f.alice.did);
  assert.equal(listed.passwords.length, 2);
  const byName = new Map(listed.passwords.map((item) => [item.name, item]));
  assert.deepEqual(byName.get("bot-regular"), {
    name: "bot-regular",
    createdAt: regularCreatedAt,
    privileged: false,
  });
  assert.deepEqual(byName.get("bot-priv"), {
    name: "bot-priv",
    createdAt: privCreatedAt,
    privileged: true,
  });
  const listedJson = JSON.stringify(listed);
  assert.equal(listedJson.includes(regularHash), false);
  assert.equal(listedJson.includes(privHash), false);
  assert.equal(listedJson.includes("atproto-app-scrypt-v1"), false);
  assert.equal(listedJson.includes("imported-app-id-"), false);

  assert.equal(await f.legacy.verifyPassword(f.alice.did, regularPw), false);

  for (const variant of [
    "abcd-ef23-gh45-jk67",
    "abcdef23gh45jk67",
    "ABCD-EF23-GH45-JK67",
    "AbCdEf23Gh45Jk67",
  ]) {
    const session = await f.legacy.createSession({
      identifier: f.alice.handle,
      password: variant,
    });
    assert.equal(decodeJwt(session.accessJwt).scope, LEGACY_SCOPES.app);
    assert.equal(
      (await f.legacy.verifyAccess(session.accessJwt)).appPasswordName,
      "bot-regular",
    );
    await assert.rejects(
      f.legacy.verifyAccess(session.accessJwt, { full: true }),
      { status: 403, error: "InsufficientScope" },
    );
    const refreshed = await f.legacy.refreshSession(session.refreshJwt);
    assert.equal(decodeJwt(refreshed.accessJwt).scope, LEGACY_SCOPES.app);
  }

  let latestPrivSession;
  for (const variant of ["7654-32ab-cdef-ghij", "765432ABCDEFGHIJ"]) {
    latestPrivSession = await f.legacy.createSession({
      identifier: f.alice.did,
      password: variant,
    });
    assert.equal(
      decodeJwt(latestPrivSession.accessJwt).scope,
      LEGACY_SCOPES.privilegedApp,
    );
    await assert.rejects(
      f.legacy.verifyAccess(latestPrivSession.accessJwt, { full: true }),
      { status: 403, error: "InsufficientScope" },
    );
    const refreshed = await f.legacy.refreshSession(
      latestPrivSession.refreshJwt,
    );
    assert.equal(
      decodeJwt(refreshed.accessJwt).scope,
      LEGACY_SCOPES.privilegedApp,
    );
    latestPrivSession = refreshed;
  }

  // App password for Alice does not authenticate Bob.
  await assert.rejects(f.legacy.authenticate(f.bob.did, regularPw), {
    status: 401,
    error: "AuthenticationRequired",
  });

  // Revoke one imported app password and verify its sessions & credentials stop working.
  const regularSession = await f.legacy.createSession({
    identifier: f.alice.did,
    password: regularPw,
  });
  await f.legacy.revokeAppPassword(f.alice.did, "bot-regular");
  await assert.rejects(f.legacy.authenticate(f.alice.did, regularPw), {
    status: 401,
    error: "AuthenticationRequired",
  });
  await assert.rejects(f.legacy.refreshSession(regularSession.refreshJwt), {
    error: "ExpiredToken",
  });
  assert.deepEqual(await f.legacy.listAppPasswords(f.alice.did), {
    passwords: [
      {
        name: "bot-priv",
        createdAt: privCreatedAt,
        privileged: true,
      },
    ],
  });

  // removePassword calls removeLegacyPasswordAuthority, cleaning up remaining imported app passwords & sessions.
  await f.legacy.removePassword(f.alice.did);
  assert.equal(await f.legacy.hasPassword(f.alice.did), false);
  assert.deepEqual(await f.legacy.listAppPasswords(f.alice.did), {
    passwords: [],
  });
  assert.equal(
    (await f.db.list("legacy:apps")).filter(
      ({ value }) => value.did === f.alice.did,
    ).length,
    0,
  );
  await assert.rejects(f.legacy.authenticate(f.alice.did, privilegedPw), {
    status: 401,
    error: "AuthenticationRequired",
  });
  await assert.rejects(f.legacy.refreshSession(latestPrivSession.refreshJwt), {
    error: "ExpiredToken",
  });
});

test("imported atproto-scrypt-v1 and atproto-app-scrypt-v1 reject wrong passwords with 401 and enforce durable rate limiting", async (t) => {
  const f = await fixture(t, { persistent: true });
  const mainPassword = "imported-main-password";
  const appPassword = "abcd-ef23-gh45-jk67";
  const appSalt = expectedAtprotoAppSalt(f.alice.did);
  await f.db.set("legacy:passwords", f.alice.did, {
    hash: await makeAtprotoScryptHash(mainPassword),
    format: ATPROTO_SCRYPT_FORMAT,
    revision: "rev-ratelimit",
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  await f.db.set("legacy:apps", `atproto-app:${f.alice.did}:rl`, {
    id: "imported-rl-app",
    did: f.alice.did,
    name: "rl-app",
    createdAt: "2026-01-01T00:00:00.000Z",
    privileged: false,
    format: ATPROTO_APP_SCRYPT_FORMAT,
    hash: await makeAtprotoScryptHash(appPassword, appSalt),
  });

  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(f.legacy.authenticate(f.alice.email, "wrong-pw"), {
      status: 401,
      error: "AuthenticationRequired",
    });
  }
  await f.reopen();
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(
      f.legacy.authenticate(f.alice.handle, "zz22-3344-5566-77aa"),
      {
        status: 401,
        error: "AuthenticationRequired",
      },
    );
  }
  await assert.rejects(f.legacy.authenticate(f.alice.did, mainPassword), {
    status: 429,
    error: "RateLimitExceeded",
  });
  await assert.rejects(f.legacy.authenticate(f.alice.did, appPassword), {
    status: 429,
    error: "RateLimitExceeded",
  });
});

test("every failed sign-in runs the same credential derivations for unknown, native and imported accounts", async (t) => {
  const f = await fixture(t);
  await f.db.set("legacy:passwords", f.alice.did, {
    hash: await makeAtprotoScryptHash("imported-main-password"),
    format: ATPROTO_SCRYPT_FORMAT,
    revision: "rev-constant-work",
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  await f.db.set("legacy:apps", `atproto-app:${f.alice.did}:constant-work`, {
    id: "imported-constant-work",
    did: f.alice.did,
    name: "constant-work",
    createdAt: "2026-01-01T00:00:00.000Z",
    privileged: false,
    format: ATPROTO_APP_SCRYPT_FORMAT,
    hash: await makeAtprotoScryptHash(
      "abcd-ef23-gh45-jk67",
      expectedAtprotoAppSalt(f.alice.did),
    ),
  });
  await f.legacy.setPassword(f.bob.did, PASSWORD);

  const accounts = [
    { label: "unknown identifier", identifier: "nobody-here@example.com" },
    { label: "native Better Auth account", identifier: f.bob.did },
    { label: "imported account", identifier: f.alice.did },
  ];
  const inputs = [
    {
      label: "ordinary password",
      password: "definitely-not-the-password",
      app: 0,
    },
    { label: "app-password-shaped", password: "zz22-3344-5566-77aa", app: 1 },
  ];
  for (const account of accounts) {
    for (const input of inputs) {
      for (const mainPasswordOnly of [false, true]) {
        const calls = { betterAuth: 0, atprotoMain: 0, atprotoApp: 0 };
        const legacy = await createLegacy({
          db: f.db,
          config: f.config,
          accounts: f.accounts,
          checks: {
            betterAuthPassword(...args) {
              calls.betterAuth += 1;
              return verifyPassword(...args);
            },
            atprotoPassword(...args) {
              calls.atprotoMain += 1;
              return verifyAtprotoScryptPassword(...args);
            },
            atprotoAppPassword(...args) {
              calls.atprotoApp += 1;
              return matchAtprotoAppPassword(...args);
            },
          },
        });
        const label = `${account.label} with ${input.label}${mainPasswordOnly ? " (main password only)" : ""}`;
        await assert.rejects(
          legacy.authenticate(account.identifier, input.password, {
            mainPasswordOnly,
          }),
          { status: 401, error: "AuthenticationRequired" },
          label,
        );
        assert.deepEqual(
          calls,
          {
            betterAuth: 1,
            atprotoMain: 1,
            atprotoApp: mainPasswordOnly ? 0 : input.app,
          },
          label,
        );
      }
    }
  }
});

test("main-password-only authentication answers an app password like a wrong password", async (t) => {
  const f = await fixture(t);
  await f.legacy.setPassword(f.bob.did, PASSWORD);
  const native = await f.legacy.createAppPassword(f.bob.did, {
    name: "native",
  });
  const importedPassword = "abcd-ef23-gh45-jk67";
  await f.db.set("legacy:apps", `atproto-app:${f.alice.did}:imported`, {
    id: "imported-main-only",
    did: f.alice.did,
    name: "imported",
    createdAt: "2026-01-01T00:00:00.000Z",
    privileged: false,
    format: ATPROTO_APP_SCRYPT_FORMAT,
    hash: await makeAtprotoScryptHash(
      importedPassword,
      expectedAtprotoAppSalt(f.alice.did),
    ),
  });
  const refusal = async (did, password) =>
    f.legacy.authenticate(did, password, { mainPasswordOnly: true }).then(
      () => assert.fail("accepted"),
      ({ status, error, message }) => ({ status, error, message }),
    );
  const wrong = await refusal(f.bob.did, "definitely-not-the-password");
  for (const [did, password] of [
    [f.bob.did, native.password],
    [f.alice.did, importedPassword],
  ]) {
    assert.equal(
      (await f.legacy.authenticate(did, password)).appPasswordName !==
        undefined,
      true,
    );
    assert.deepEqual(await refusal(did, password), wrong);
  }
  assert.equal(
    (
      await f.legacy.authenticate(f.bob.did, PASSWORD, {
        mainPasswordOnly: true,
      })
    ).passwordRevision !== undefined,
    true,
  );
});

test("app-password listings read imported rows by exact DID prefix and merge them with native rows", async (t) => {
  const f = await fixture(t);
  const imported = (did, label) => ({
    key: `atproto-app:${did}:${label}`,
    value: {
      id: `id-${label}`,
      did,
      name: label,
      createdAt: "2026-01-01T00:00:00.000Z",
      privileged: false,
      format: ATPROTO_APP_SCRYPT_FORMAT,
      hash: "unused",
    },
  });
  // One DID is a prefix of another; wildcard characters and case differ only by a character.
  const dids = [
    "did:web:a.example",
    "did:web:a.example:b",
    "did:web:A.example",
    "did:web:a_example",
    "did:web:aXexample",
  ];
  for (const did of dids) {
    const { key, value } = imported(did, `app-${dids.indexOf(did)}`);
    await f.db.set("legacy:apps", key, value);
  }
  await f.db.set("legacy:apps", "0nativedigest", {
    id: "native-id",
    did: "did:web:a.example",
    name: "native-app",
    createdAt: "2026-01-01T00:00:00.000Z",
    privileged: true,
  });
  await f.db.set("legacy:apps", "fnativeother", {
    id: "native-other",
    did: "did:web:a.example:b",
    name: "native-other",
    createdAt: "2026-01-01T00:00:00.000Z",
    privileged: false,
  });

  const names = (rows) => rows.map(({ value }) => value.name);
  assert.deepEqual(
    names(await listImportedLegacyApps(f.db, "did:web:a.example")),
    ["app-0"],
  );
  assert.deepEqual(
    names(await listImportedLegacyApps(f.db, "did:web:a.example:b")),
    ["app-1"],
  );
  assert.deepEqual(
    names(await listImportedLegacyApps(f.db, "did:web:a_example")),
    ["app-3"],
  );
  assert.deepEqual(names(await listLegacyApps(f.db, "did:web:a.example")), [
    "native-app",
    "app-0",
  ]);
  assert.deepEqual(names(await listLegacyApps(f.db, "did:web:a.example:b")), [
    "app-1",
    "native-other",
  ]);
  assert.deepEqual(await listLegacyApps(f.db, "did:web:unknown.example"), []);
});

test("a taken-down account signs in only with its main password and only when it asks for a takendown session", async (t) => {
  const { legacy, alice } = await fixture(t);
  await legacy.setPassword(alice.did, PASSWORD);
  const app = await legacy.createAppPassword(alice.did, { name: "phone" });
  const before = await legacy.createSession({
    identifier: alice.did,
    password: PASSWORD,
  });
  const appSession = await legacy.createSession({
    identifier: alice.did,
    password: app.password,
  });
  alice.takedownRef = "case-1";

  // A wrong password never reveals the state.
  for (const allowTakendown of [false, true])
    await assert.rejects(
      legacy.createSession({
        identifier: alice.did,
        password: "not-the-password",
        allowTakendown,
      }),
      { status: 401, error: "AuthenticationRequired" },
    );
  await assert.rejects(
    legacy.createSession({ identifier: alice.did, password: PASSWORD }),
    { status: 401, error: "AccountTakedown" },
  );
  // An app password is refused like a wrong password, whatever was asked.
  for (const allowTakendown of [false, true])
    await assert.rejects(
      legacy.createSession({
        identifier: alice.did,
        password: app.password,
        allowTakendown,
      }),
      { status: 401, error: "AuthenticationRequired" },
    );

  const session = await legacy.createSession({
    identifier: alice.did,
    password: PASSWORD,
    allowTakendown: true,
  });
  const access = decodeJwt(session.accessJwt);
  assert.equal(access.scope, LEGACY_SCOPES.takendown);
  assert.equal(access.exp - access.iat, 2 * 60 * 60);
  assert.equal(decodeJwt(session.refreshJwt).scope, LEGACY_SCOPES.refresh);
  assert.equal(session.active, false);
  assert.equal(session.status, "takendown");

  // Sessions made before the takedown stop working; none can refresh.
  for (const old of [before, appSession]) {
    await assert.rejects(legacy.verifyAccess(old.accessJwt), { status: 401 });
    await assert.rejects(legacy.refreshSession(old.refreshJwt), {
      status: 401,
      error: "AccountTakedown",
    });
  }
  await assert.rejects(legacy.refreshSession(session.refreshJwt), {
    status: 401,
    error: "AccountTakedown",
  });
});

test("a takendown session needs the migration option, and reversing the takedown ends it", async (t) => {
  const { legacy, alice, resign } = await fixture(t);
  await legacy.setPassword(alice.did, PASSWORD);
  alice.takedownRef = "case-1";
  const session = await legacy.createSession({
    identifier: alice.did,
    password: PASSWORD,
    allowTakendown: true,
  });
  await assert.rejects(legacy.verifyAccess(session.accessJwt), {
    error: "InvalidToken",
  });
  await assert.rejects(legacy.verifyAccess(session.accessJwt, { full: true }), {
    error: "InvalidToken",
  });
  const credential = await legacy.verifyAccess(session.accessJwt, {
    takendown: true,
  });
  assert.equal(credential.scope, LEGACY_SCOPES.takendown);
  assert.equal(
    (
      await legacy.verifyAccess(session.accessJwt, {
        full: true,
        takendown: true,
      })
    ).account.did,
    alice.did,
  );
  await legacy.assertAccessCurrent(credential);

  // Two hours is the longest a takendown access token may live.
  const { iat } = decodeJwt(session.accessJwt);
  await assert.rejects(
    legacy.verifyAccess(
      await resign(session.accessJwt, { exp: iat + 2 * 60 * 60 + 1 }),
      { takendown: true },
    ),
    { error: "InvalidToken" },
  );

  delete alice.takedownRef;
  await assert.rejects(
    legacy.verifyAccess(session.accessJwt, { takendown: true }),
    { error: "ExpiredToken" },
  );
  await assert.rejects(legacy.assertAccessCurrent(credential), {
    error: "ExpiredToken",
  });
  const normal = await legacy.createSession({
    identifier: alice.did,
    password: PASSWORD,
  });
  assert.equal(decodeJwt(normal.accessJwt).scope, LEGACY_SCOPES.access);
  assert.equal(normal.active, true);
});

test("a sign-in that races the takedown gets no session", async (t) => {
  const { legacy, alice, accounts } = await fixture(t);
  await legacy.setPassword(alice.did, PASSWORD);
  // The takedown lands while the session is being prepared.
  const getDocument = accounts.plcClient.getDocument;
  accounts.plcClient.getDocument = async (did) => {
    alice.takedownRef = "race";
    return getDocument(did);
  };
  await assert.rejects(
    legacy.createSession({ identifier: alice.did, password: PASSWORD }),
    { status: 401, error: "AccountTakedown" },
  );
  assert.deepEqual(await legacy.listSessions(alice.did), []);
});

test("an app-password sign-in that races the takedown gets no takendown session", async (t) => {
  const { legacy, alice, accounts } = await fixture(t);
  await legacy.setPassword(alice.did, PASSWORD);
  const app = await legacy.createAppPassword(alice.did, { name: "phone" });
  // The takedown lands after the app password was verified, before issuance.
  const resourceFor = accounts.resourceFor;
  accounts.resourceFor = async (row) => {
    const resource = await resourceFor(row);
    alice.takedownRef = "race";
    return resource;
  };
  await assert.rejects(
    legacy.createSession({
      identifier: alice.did,
      password: app.password,
      allowTakendown: true,
    }),
    { status: 401, error: "AuthenticationRequired" },
  );
  assert.deepEqual(await legacy.listSessions(alice.did), []);
});

test("a taken-down account cannot create app passwords but can still reset its password", async (t) => {
  const { legacy, alice } = await fixture(t);
  alice.takedownRef = "case-1";
  await assert.rejects(legacy.createAppPassword(alice.did, { name: "late" }), {
    status: 401,
    error: "AccountTakedown",
  });
  await legacy.setPassword(alice.did, PASSWORD);
  assert.equal(await legacy.hasPassword(alice.did), true);
});

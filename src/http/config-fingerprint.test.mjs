import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createConfigFingerprint,
  keyringCheckValue,
  readApplicationIdentity,
  secretCheckValue,
} from "../../dist/src/http/config-fingerprint.js";

const hexDigest = /^[0-9a-f]{64}$/;
const check = /^[0-9a-f]{12}$/;

const fullInput = (overrides = {}) => ({
  application: { version: "1.2.3", revision: "a".repeat(40) },
  schema: {
    backend: "postgresql",
    identity: "b".repeat(64),
    migrations: 5,
    head: "20261209114432_account_departure_lanes",
  },
  keyring: {
    activeKeyId: "key-2026",
    keyChecks: new Map([
      ["key-2026", "0123456789ab"],
      ["key-2025", "ba9876543210"],
    ]),
  },
  verifier: {
    fingerprint: {
      digest: "c".repeat(64),
      targetsDigest: "d".repeat(64),
      caDigest: "e".repeat(64),
      origins: 2,
    },
  },
  trust: {
    issuer: "https://entryway.example.test",
    serviceDid: "did:web:entryway.example.test",
    jwtPublicKeyHex: "f".repeat(66),
    plcRotationKeyDid: "did:key:zRotation",
  },
  plcRecoveryKeyDid: "did:key:zRecovery",
  adminUcanDid: "did:key:zAdminUcan",
  secretChecks: { dpop: "111111111111", session: "222222222222" },
  trustedClientIds: [
    "https://a.example.test/client-metadata.json",
    "https://b.example.test/client-metadata.json",
  ],
  healthContacts: {
    fleet: "fixture-fleet@example.test",
    hosts: { "host-a": "a@example.test", "host-b": "b@example.test" },
  },
  ...overrides,
});

const build = (input, authority = "registry-serving") =>
  createConfigFingerprint(input)(authority);

test("the fingerprint has exactly the ruled keys in order", () => {
  const result = build(fullInput(), "bootstrap");
  assert.deepEqual(Object.keys(result), [
    "digest",
    "application",
    "schema",
    "authority",
    "keyring",
    "verifier",
    "signing",
    "secrets",
    "clients",
    "healthContacts",
  ]);
  assert.match(result.digest, hexDigest);
  assert.deepEqual(Object.keys(result.application), ["version", "revision"]);
  assert.deepEqual(Object.keys(result.schema), [
    "backend",
    "identity",
    "migrations",
    "head",
  ]);
  assert.equal(result.authority, "bootstrap");
  assert.deepEqual(Object.keys(result.keyring), [
    "activeKeyId",
    "keyIds",
    "keyChecks",
  ]);
  assert.deepEqual(result.keyring.keyIds, ["key-2025", "key-2026"]);
  assert.deepEqual(
    Object.keys(result.keyring.keyChecks),
    result.keyring.keyIds,
  );
  assert.deepEqual(Object.keys(result.verifier), [
    "digest",
    "targetsDigest",
    "caDigest",
    "origins",
  ]);
  assert.deepEqual(Object.keys(result.signing), [
    "issuer",
    "serviceDid",
    "jwtPublicKeyHex",
    "plcRotationKeyDid",
    "plcRecoveryKeyDid",
    "adminUcanDid",
  ]);
  assert.deepEqual(Object.keys(result.secrets), ["dpop", "session"]);
  assert.deepEqual(Object.keys(result.clients), ["trustedDigest"]);
  assert.deepEqual(Object.keys(result.healthContacts), ["digest"]);
  assert.equal(build(fullInput()).authority, "registry-serving");
});

test("the fingerprint is frozen all the way down", () => {
  const result = build(fullInput());
  assert.throws(() => {
    "use strict";
    result.keyring.keyIds.push("key-x");
  });
  assert.throws(() => {
    "use strict";
    result.keyring.keyChecks["key-2026"] = "000000000000";
  });
  assert.throws(() => {
    "use strict";
    result.secrets.dpop = "000000000000";
  });
  assert.equal(result.keyring.keyChecks["key-2026"], "0123456789ab");
});

test("absent keyring, verifier and trust report null and still digest", () => {
  const result = build(
    fullInput({ keyring: undefined, verifier: undefined, trust: undefined }),
  );
  assert.equal(result.keyring, null);
  assert.equal(result.verifier, null);
  assert.equal(result.signing, null);
  assert.match(result.digest, hexDigest);
});

test("the digest follows every part and ignores insertion order and duplicates", () => {
  const base = fullInput();
  const digest = (input, authority) => build(input, authority).digest;
  const expected = digest(base);
  const changes = {
    version: { application: { ...base.application, version: "1.2.4" } },
    revision: {
      application: { ...base.application, revision: "9".repeat(40) },
    },
    "no revision": { application: { version: "1.2.3" } },
    identity: { schema: { ...base.schema, identity: "9".repeat(64) } },
    migrations: { schema: { ...base.schema, migrations: 6 } },
    head: { schema: { ...base.schema, head: "other" } },
    backend: { schema: { ...base.schema, backend: "sqlite" } },
    "active key": {
      keyring: { ...base.keyring, activeKeyId: "key-2025" },
    },
    "added key": {
      keyring: {
        ...base.keyring,
        keyChecks: new Map([
          ...base.keyring.keyChecks,
          ["key-2027", "123123123123"],
        ]),
      },
    },
    "key check": {
      keyring: {
        ...base.keyring,
        keyChecks: new Map([
          ...base.keyring.keyChecks,
          ["key-2026", "999999999999"],
        ]),
      },
    },
    verifier: {
      verifier: {
        fingerprint: { ...base.verifier.fingerprint, digest: "8".repeat(64) },
      },
    },
    issuer: { trust: { ...base.trust, issuer: "https://other.example.test" } },
    serviceDid: { trust: { ...base.trust, serviceDid: "did:web:other" } },
    jwt: { trust: { ...base.trust, jwtPublicKeyHex: "7".repeat(66) } },
    rotation: { trust: { ...base.trust, plcRotationKeyDid: "did:key:zOther" } },
    recovery: { plcRecoveryKeyDid: "did:key:zOtherRecovery" },
    "other UCAN key": { adminUcanDid: "did:key:zOtherAdminUcan" },
    "no UCAN key": { adminUcanDid: null },
    dpop: { secretChecks: { ...base.secretChecks, dpop: "333333333333" } },
    session: {
      secretChecks: { ...base.secretChecks, session: "444444444444" },
    },
    clients: { trustedClientIds: [base.trustedClientIds[0]] },
    contact: {
      healthContacts: {
        ...base.healthContacts,
        hosts: {
          ...base.healthContacts.hosts,
          "host-a": "changed@example.test",
        },
      },
    },
    fleet: {
      healthContacts: { ...base.healthContacts, fleet: "other@example.test" },
    },
  };
  for (const [name, change] of Object.entries(changes))
    assert.notEqual(digest({ ...base, ...change }), expected, name);
  assert.notEqual(digest(base, "bootstrap"), expected, "authority");
  assert.equal(
    digest({
      ...base,
      keyring: {
        ...base.keyring,
        keyChecks: new Map([...base.keyring.keyChecks].reverse()),
      },
    }),
    expected,
  );
  assert.equal(
    digest({
      ...base,
      trustedClientIds: [
        base.trustedClientIds[1],
        base.trustedClientIds[0],
        base.trustedClientIds[1],
      ],
    }),
    expected,
  );
  assert.equal(
    digest({
      ...base,
      healthContacts: {
        ...base.healthContacts,
        hosts: Object.fromEntries(
          Object.entries(base.healthContacts.hosts).reverse(),
        ),
      },
    }),
    expected,
  );
});

test("trusted clients: empty differs from one, and origins differ", () => {
  const digest = (trustedClientIds) =>
    build(fullInput({ trustedClientIds })).clients.trustedDigest;
  const a = ["https://a.example.test/client-metadata.json"];
  const b = ["https://b.example.test/client-metadata.json"];
  assert.notEqual(digest([]), digest(a));
  assert.notEqual(digest(a), digest(b));
});

test("no contact address and no client URL is reported", () => {
  const result = build(
    fullInput({
      trustedClientIds: ["https://client.example.test/fixture-client.json"],
    }),
  );
  const text = JSON.stringify(result);
  assert.ok(!text.includes("fixture-fleet"));
  assert.ok(!text.includes("fixture-client"));
});

test("keyring check values are keyed, bound to the key ID and leak no key", () => {
  const key = Buffer.from("Fixture-Keyring-Key_ZZ-012345678");
  assert.equal(key.length, 32);
  const other = randomBytes(32);
  const value = keyringCheckValue("key-a", key);
  assert.match(value, check);
  assert.equal(keyringCheckValue("key-a", key), value);
  assert.equal(
    value,
    createHmac("sha256", key)
      .update("entryway:config-fingerprint:keyring-check:v1:key-a")
      .digest("hex")
      .slice(0, 12),
  );
  assert.notEqual(value, keyringCheckValue("key-a", other));
  assert.notEqual(value, keyringCheckValue("key-b", key));
  assert.notEqual(
    value,
    createHash("sha256").update(key).digest("hex").slice(0, 12),
  );
  const withKey = (bytes) =>
    build(
      fullInput({
        keyring: {
          activeKeyId: "key-a",
          keyChecks: new Map([["key-a", keyringCheckValue("key-a", bytes)]]),
        },
      }),
    );
  const same = withKey(key);
  const different = withKey(other);
  assert.deepEqual(same.keyring.keyIds, different.keyring.keyIds);
  assert.notEqual(
    same.keyring.keyChecks["key-a"],
    different.keyring.keyChecks["key-a"],
  );
  assert.notEqual(same.digest, different.digest);
  const text = JSON.stringify(same);
  for (const form of [
    "Fixture-Keyring-Key",
    key.toString("base64"),
    key.toString("base64url"),
    key.toString("hex"),
  ])
    assert.ok(!text.includes(form));
  for (const form of [key.toString("base64"), key.toString("hex")])
    for (let at = 0; at + 16 <= form.length; at += 1)
      assert.ok(!text.includes(form.slice(at, at + 16)));
});

test("secret check values are keyed, separated by name and leak no secret", () => {
  const strong = randomBytes(32).toString("hex");
  const other = randomBytes(32).toString("hex");
  const value = secretCheckValue("dpop", strong);
  assert.match(value, check);
  assert.equal(secretCheckValue("dpop", strong), value);
  assert.equal(
    value,
    createHmac("sha256", Buffer.from(strong))
      .update("entryway:config-fingerprint:secret-check:v1:dpop")
      .digest("hex")
      .slice(0, 12),
  );
  assert.notEqual(value, secretCheckValue("session", strong));
  assert.notEqual(value, secretCheckValue("dpop", other));
  assert.notEqual(
    value,
    createHash("sha256").update(strong).digest("hex").slice(0, 12),
  );
  assert.ok(!strong.toLowerCase().includes(value));
  const text = JSON.stringify(
    build(
      fullInput({
        secretChecks: {
          dpop: secretCheckValue("dpop", strong),
          session: secretCheckValue("session", strong),
        },
      }),
    ),
  );
  const forms = [
    strong,
    Buffer.from(strong).toString("base64"),
    Buffer.from(strong, "hex").toString("base64"),
  ];
  for (const form of forms) assert.ok(!text.includes(form));
  for (let at = 0; at + 16 <= strong.length; at += 1)
    assert.ok(!text.includes(strong.slice(at, at + 16)));
  for (const weak of [
    "password",
    "",
    undefined,
    "a".repeat(63),
    "a".repeat(65),
    "g".repeat(64),
    "a".repeat(64),
    "0123456".repeat(9) + "0",
  ])
    assert.equal(secretCheckValue("dpop", weak), null, String(weak));
  const weakA = build(
    fullInput({
      secretChecks: {
        dpop: secretCheckValue("dpop", "password"),
        session: secretCheckValue("session", "password"),
      },
    }),
  );
  const weakB = build(
    fullInput({
      secretChecks: {
        dpop: secretCheckValue("dpop", "hunter2"),
        session: secretCheckValue("session", "hunter2"),
      },
    }),
  );
  assert.equal(weakA.digest, weakB.digest);
  assert.deepEqual(weakA.secrets, { dpop: null, session: null });
});

test("the revision is an allow-listed 40-character commit and nothing else is copied", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(
    readApplicationIdentity({ RAILWAY_GIT_COMMIT_SHA: sha }).revision,
    sha,
  );
  for (const bad of ["", sha.toUpperCase(), sha.slice(1), `${sha}\n`])
    assert.ok(
      !("revision" in readApplicationIdentity({ RAILWAY_GIT_COMMIT_SHA: bad })),
      JSON.stringify(bad),
    );
  const text = JSON.stringify(
    readApplicationIdentity({
      RAILWAY_GIT_COMMIT_SHA: sha,
      DATABASE_URL: "postgres://fixture-user:fixture-pass@db.example.test/x",
      ADMIN_PASSWORD: "fixture-admin-password",
      RAILWAY_GIT_COMMIT_MESSAGE: "fixture commit message",
    }),
  );
  for (const leaked of ["fixture-user", "fixture-admin", "fixture commit"])
    assert.ok(!text.includes(leaked));
});

test("the baked image revision wins; Railway's commit is the fallback", () => {
  const baked = "0123456789abcdef0123456789abcdef01234567";
  const railway = "fedcba9876543210fedcba9876543210fedcba98";
  assert.equal(
    readApplicationIdentity({ ENTRYWAY_REVISION: baked }).revision,
    baked,
  );
  assert.equal(
    readApplicationIdentity({
      ENTRYWAY_REVISION: baked,
      RAILWAY_GIT_COMMIT_SHA: railway,
    }).revision,
    baked,
  );
  for (const bad of ["", baked.toUpperCase(), baked.slice(1), `${baked}\n`]) {
    assert.equal(
      readApplicationIdentity({
        ENTRYWAY_REVISION: bad,
        RAILWAY_GIT_COMMIT_SHA: railway,
      }).revision,
      railway,
      JSON.stringify(bad),
    );
    assert.ok(
      !("revision" in readApplicationIdentity({ ENTRYWAY_REVISION: bad })),
      JSON.stringify(bad),
    );
    assert.ok(
      !(
        "revision" in
        readApplicationIdentity({
          ENTRYWAY_REVISION: bad,
          RAILWAY_GIT_COMMIT_SHA: bad,
        })
      ),
      JSON.stringify(bad),
    );
  }
  assert.ok(!("revision" in readApplicationIdentity({})));
  const text = JSON.stringify(
    readApplicationIdentity({
      ENTRYWAY_REVISION: baked,
      DATABASE_URL: "postgres://fixture-user:fixture-pass@db.example.test/x",
      ADMIN_PASSWORD: "fixture-admin-password",
    }),
  );
  for (const leaked of ["fixture-user", "fixture-admin"])
    assert.ok(!text.includes(leaked));
});

test("the version is the package version", () => {
  assert.equal(
    readApplicationIdentity({}).version,
    JSON.parse(readFileSync("package.json", "utf8")).version,
  );
});

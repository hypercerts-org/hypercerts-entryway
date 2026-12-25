import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { verifyJwt } from "@atproto/xrpc-server";
import { decodeProtectedHeader } from "jose";
import { createSpacesMigrationClient } from "../../../dist/src/pds/spaces-migration-client.js";
import { Secp256k1MigrationPlcSigner } from "../../../dist/src/plc/signing.js";
import { createKemPublisher } from "../../../dist/src/features/spaces-migration/publish-kem.js";

async function makeSignerAndGenesis() {
  const hot = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const repoKey = await Secp256k1Keypair.create();
  const customKey = await Secp256k1Keypair.create();
  const kemKey = (await P256Keypair.create()).did();
  const signer = await Secp256k1MigrationPlcSigner.fromHex(
    Buffer.from(await hot.export()).toString("hex"),
  );
  const { did, op } = await signer.signGenesis({
    signingKey: repoKey.did(),
    rotationKeys: [offline.did(), hot.did()],
    handle: "alice.example",
    pds: "https://pds.example",
  });
  const withCustom = await signer.signPublicUpdate(
    op,
    {
      verificationMethods: {
        ...op.verificationMethods,
        custom: customKey.did(),
      },
    },
    async () => {},
  );
  return {
    signer,
    hot,
    offline,
    repoKey,
    customKey,
    kemKey,
    did,
    genesis: withCustom,
  };
}

test("signKemPublication adds atproto_kem, preserves all other fields, and persists before returning", async () => {
  const { signer, repoKey, customKey, kemKey, genesis } =
    await makeSignerAndGenesis();
  let persisted = 0;
  const signed = await signer.signKemPublication(
    genesis,
    {
      kemKey,
      expectedSigningKey: repoKey.did(),
      expectedPdsEndpoint: "https://pds.example",
    },
    async (op, facts, cid) => {
      persisted += 1;
      assert.equal(facts.verificationMethods.atproto_kem, kemKey);
      assert.equal(facts.verificationMethods.atproto, repoKey.did());
      assert.equal(facts.verificationMethods.custom, customKey.did());
      assert.deepEqual(facts.rotationKeys, genesis.rotationKeys);
      assert.deepEqual(facts.alsoKnownAs, genesis.alsoKnownAs);
      assert.deepEqual(facts.services, genesis.services);
      assert.ok(cid.length > 0 && typeof op.sig === "string");
    },
  );
  assert.equal(persisted, 1);
  assert.equal(signed.verificationMethods.atproto_kem, kemKey);
  assert.equal(signed.verificationMethods.custom, customKey.did());
});

test("signKemPublication refuses invalid or foreign heads without calling persist", async () => {
  const { signer, repoKey, kemKey, genesis } = await makeSignerAndGenesis();
  const otherKey = (await Secp256k1Keypair.create()).did();
  const otherSigner = await Secp256k1MigrationPlcSigner.fromHex(
    Buffer.from(
      await (await Secp256k1Keypair.create({ exportable: true })).export(),
    ).toString("hex"),
  );
  const cases = [
    [
      "tombstone",
      signer,
      { type: "plc_tombstone", prev: "bafyreia", sig: "abc" },
      {
        kemKey,
        expectedSigningKey: repoKey.did(),
        expectedPdsEndpoint: "https://pds.example",
      },
      "IdentityTombstoned",
    ],
    [
      "missing hot key",
      otherSigner,
      genesis,
      {
        kemKey,
        expectedSigningKey: repoKey.did(),
        expectedPdsEndpoint: "https://pds.example",
      },
      "AuthorityNotDelegated",
    ],
    [
      "signing key mismatch",
      signer,
      genesis,
      {
        kemKey,
        expectedSigningKey: otherKey,
        expectedPdsEndpoint: "https://pds.example",
      },
      "SigningKeyMismatch",
    ],
    [
      "endpoint mismatch",
      signer,
      genesis,
      {
        kemKey,
        expectedSigningKey: repoKey.did(),
        expectedPdsEndpoint: "https://other.example",
      },
      "EndpointMismatch",
    ],
    [
      "invalid kemKey",
      signer,
      genesis,
      {
        kemKey: "not-a-did-key",
        expectedSigningKey: repoKey.did(),
        expectedPdsEndpoint: "https://pds.example",
      },
      "InvalidPlcOperation",
    ],
  ];
  for (const [label, activeSigner, head, input, code] of cases) {
    let called = false;
    await assert.rejects(
      () =>
        activeSigner.signKemPublication(head, input, async () => {
          called = true;
        }),
      (err) => err?.code === code,
      label,
    );
    assert.equal(called, false, `${label}: persist must not be called`);
  }
});

test("createSpacesMigrationClient mints valid ES256K entryway_service JWT, hides private key, and classifies errors", async () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const jwtJwk = privateKey.export({ format: "jwk" });
  const keypair = await Secp256k1Keypair.import(
    Buffer.from(jwtJwk.d, "base64url"),
  );
  const kemKey = (await P256Keypair.create()).did();
  const signingKey = (await Secp256k1Keypair.create()).did();
  const pds = {
    id: "one",
    did: "did:web:one.example",
    url: "https://one.example",
    internalUrl: "https://one.internal",
    revision: 1,
  };
  const verifier = {
    ca: Buffer.from("ca"),
    targets: new Map([["https://one.internal", ["127.0.0.1"]]]),
  };
  const placement = { resolveAuthenticated: async () => pds };
  let nextResponse = () =>
    new Response(JSON.stringify({ kemKey, signingKey }), { status: 200 });
  let seenAuth = "";
  const client = await createSpacesMigrationClient({
    serviceDid: "did:web:entryway.example",
    jwtJwk,
    placement,
    registryVerifier: verifier,
    registryTransport: async (_url, options) => {
      seenAuth = options.headers.authorization;
      return nextResponse();
    },
  });
  assert.equal(JSON.stringify(client).includes(jwtJwk.d), false);

  const prepared = await client.prepareSpacesMigration(pds, "did:plc:alice");
  assert.deepEqual(prepared, { kemKey, signingKey });
  const token = seenAuth.replace(/^Bearer /, "");
  const header = decodeProtectedHeader(token);
  assert.equal(header.alg, "ES256K");
  assert.equal(header.typ, "JWT");
  const payload = await verifyJwt(
    token,
    pds.did,
    "internal.pds.prepareSpacesMigration",
    async (iss) => {
      assert.equal(iss, "did:web:entryway.example");
      return keypair.did();
    },
  );
  assert.equal(payload.iss, "did:web:entryway.example");
  assert.equal(payload.aud, pds.did);
  assert.equal(payload.lxm, "internal.pds.prepareSpacesMigration");
  assert.ok(payload.exp - payload.iat <= 60);

  const errorCases = [
    [
      "NotFound",
      () =>
        new Response(JSON.stringify({ error: "NotFound" }), { status: 400 }),
      "not-found",
    ],
    [
      "KemKeyNotPublished",
      () =>
        new Response(JSON.stringify({ error: "KemKeyNotPublished" }), {
          status: 400,
        }),
      "kem-key-not-published",
    ],
    [
      "404 unsupported",
      () => new Response("Not Found", { status: 404 }),
      "unsupported",
    ],
    [
      "501 unsupported",
      () => new Response("Not Implemented", { status: 501 }),
      "unsupported",
    ],
    [
      "MethodNotImplemented",
      () =>
        new Response(JSON.stringify({ error: "MethodNotImplemented" }), {
          status: 400,
        }),
      "unsupported",
    ],
    [
      "0.5.x catch-all",
      () =>
        new Response(
          JSON.stringify({
            error: "InvalidRequest",
            message:
              "No service configured for internal.pds.prepareSpacesMigration",
          }),
          { status: 400 },
        ),
      "unsupported",
    ],
    [
      "malformed kemKey",
      () =>
        new Response(JSON.stringify({ kemKey: "bad", signingKey }), {
          status: 200,
        }),
      "invalid-response",
    ],
    [
      "503 transient",
      () => new Response("unavailable", { status: 503 }),
      "upstream-transient",
    ],
  ];
  for (const [label, respond, expectedReason] of errorCases) {
    nextResponse = respond;
    await assert.rejects(
      () => client.prepareSpacesMigration(pds, "did:plc:alice"),
      (err) =>
        err?.reason === expectedReason &&
        !String(err?.message).includes(jwtJwk.d),
      label,
    );
  }
});

test("publishKem enforces account and PLC eligibility without signing", async () => {
  const { signer, repoKey, kemKey, did, genesis } =
    await makeSignerAndGenesis();
  const otherKey = (await Secp256k1Keypair.create()).did();
  let signedCount = 0;
  const guardedSigner = {
    publicKey: () => signer.publicKey(),
    signKemPublication: async () => {
      signedCount += 1;
      throw new Error("must not sign");
    },
  };
  const baseRow = {
    did,
    status: "active",
    pdsId: "one",
    pdsRevision: 1,
  };
  const pds = {
    id: "one",
    did: "did:web:one.example",
    url: "https://pds.example",
    internalUrl: "https://pds.internal",
    revision: 1,
  };
  const runCase = async (overrides = {}) => {
    const publish = createKemPublisher({
      db: { get: async () => null, transact: async (fn) => fn() },
      custody: { recordSigned: async () => {} },
      config: { plcUrl: "https://plc.example" },
      get: async () => (overrides.row === undefined ? baseRow : overrides.row),
      pdsFor: async () => overrides.pds ?? pds,
      placement: {},
      registryVerifier: {},
      journal: async () => {},
      serialized: overrides.serialized ?? (async (_d, perform) => perform()),
      assertNoMigration: overrides.assertNoMigration ?? (async () => {}),
      plcClient: {
        getLastOp: async () => overrides.head ?? genesis,
        sendOperation: async () => {
          throw new Error("must not send");
        },
      },
      plcSigner: guardedSigner,
      ownership: {},
      spacesMigrationClient: {
        prepareSpacesMigration:
          overrides.prepare ??
          (async () => ({ kemKey, signingKey: repoKey.did() })),
        completeSpacesMigration: async () => {},
      },
    });
    return publish(overrides.did ?? did);
  };

  assert.deepEqual(await runCase({ did: "did:web:alice.example" }), {
    status: "unpublishable",
    reason: "did-web",
  });
  for (const status of ["provisioning", "deleted", "departed"]) {
    assert.deepEqual(await runCase({ row: { ...baseRow, status } }), {
      status: "excluded",
      reason: "not-hosted",
    });
  }
  assert.deepEqual(
    await runCase({ row: { ...baseRow, status: "deactivated" } }),
    {
      status: "parked",
      reason: "deactivated",
    },
  );
  assert.deepEqual(
    await runCase({ row: { ...baseRow, takedownRef: "td-1" } }),
    { status: "parked", reason: "taken-down" },
  );
  assert.deepEqual(
    await runCase({
      assertNoMigration: async () => {
        throw Object.assign(new Error("busy"), { code: "MigrationPending" });
      },
    }),
    { status: "deferred", reason: "migration-pending" },
  );
  assert.deepEqual(
    await runCase({
      serialized: async () => {
        throw Object.assign(new Error("busy"), { code: "OperationConflict" });
      },
    }),
    { status: "deferred", reason: "operation-busy" },
  );
  assert.deepEqual(
    await runCase({
      head: { type: "plc_tombstone", prev: "bafyreia", sig: "abc" },
    }),
    { status: "unpublishable", reason: "tombstoned" },
  );
  assert.deepEqual(
    await runCase({
      head: { ...genesis, rotationKeys: [otherKey] },
    }),
    { status: "deferred", reason: "authority-not-delegated" },
  );
  assert.deepEqual(
    await runCase({
      prepare: async () => ({ kemKey, signingKey: otherKey }),
    }),
    { status: "unpublishable", reason: "signing-key-not-held" },
  );
  assert.deepEqual(
    await runCase({
      pds: { ...pds, url: "https://other.example" },
    }),
    { status: "unpublishable", reason: "wrong-host" },
  );
  for (const [reason, expected] of [
    ["not-found", "pds-not-found"],
    ["unsupported", "pds-unsupported"],
  ]) {
    const err = Object.assign(new Error(reason), { reason });
    const { SpacesMigrationPdsError } =
      await import("../../../dist/src/pds/spaces-migration-client.js");
    assert.deepEqual(
      await runCase({
        prepare: async () => {
          throw new SpacesMigrationPdsError(reason, 404, "NotFound", reason);
        },
      }),
      { status: "excluded", reason: expected },
      err.message,
    );
  }
  assert.equal(signedCount, 0);
});

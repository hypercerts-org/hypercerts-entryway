// An Entryway-signed move names the destination's `#atproto_kem` key or none,
// and never the previous host's: a current PDS refuses a document naming a
// KEM key it does not hold.
import assert from "node:assert/strict";
import test from "node:test";
import { cidForCbor } from "@atproto/common";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { base58btc } from "multiformats/bases/base58";
import * as plc from "@did-plc/lib";
import { Secp256k1MigrationPlcSigner } from "../../dist/src/plc/signing.js";
import { validateStagedMove } from "../../dist/src/plc/policy.js";
import { rejectedPlcSubmission } from "../../dist/src/pds/xrpc-response.js";
import { xrpc } from "../support/plain-xrpc.mjs";

const handle = "moved.example.test";
const pdsUrl = "https://destination.example.test";

async function world() {
  const entryway = await Secp256k1Keypair.create({ exportable: true });
  const user = await Secp256k1Keypair.create();
  const previousHost = await Secp256k1Keypair.create();
  const destinationRepo = await Secp256k1Keypair.create();
  const previousKem = (await P256Keypair.create()).did();
  const destinationKem = (await P256Keypair.create()).did();
  const signer = await Secp256k1MigrationPlcSigner.fromHex(
    Buffer.from(await entryway.export()).toString("hex"),
  );
  const facts = plc.formatAtprotoOp({
    signingKey: previousHost.did(),
    handle,
    pds: "https://previous.example.test",
    rotationKeys: [user.did(), entryway.did()],
    prev: null,
  });
  facts.verificationMethods.atproto_kem = previousKem;
  facts.verificationMethods.other = user.did();
  const previous = await plc.signOperation(facts, entryway);
  return {
    entryway,
    user,
    signer,
    previous,
    previousKem,
    destinationKem,
    repositoryKey: destinationRepo.did(),
  };
}
const expectedMethods = (w, kem) => ({
  atproto: w.repositoryKey,
  other: w.user.did(),
  ...(kem ? { atproto_kem: kem } : {}),
});
const persist = async () => {};

for (const [name, kemKey] of [
  ["the destination's reserved key", "destination"],
  ["no key when the destination reports none", undefined],
]) {
  const pick = (w) => (kemKey ? w.destinationKem : undefined);
  const destination = (w) => ({
    repositoryKey: w.repositoryKey,
    kemKey: pick(w),
  });
  test(`managed move, repair, arrival and migration moves name ${name}, never the previous host's`, async () => {
    const w = await world();
    const want = expectedMethods(w, pick(w));
    const moves = [
      await w.signer.signManagedMove(
        w.previous,
        destination(w),
        pdsUrl,
        persist,
      ),
      await w.signer.signManagedRepair(w.previous, destination(w), persist),
      (
        await w.signer.signArrivalMove(
          {
            handoffOperation: w.previous,
            destination: destination(w),
            endpoint: pdsUrl,
            handle,
          },
          persist,
        )
      ).operation,
      (
        await w.signer.signMigrationMove(
          {
            workflowId: "workflow",
            did: "did:plc:kem",
            handoffOperation: w.previous,
            targetPdsUrl: pdsUrl,
            target: destination(w),
            handle,
          },
          persist,
        )
      ).operation,
    ];
    for (const move of moves) {
      assert.deepEqual(move.verificationMethods, want);
      assert.notEqual(move.verificationMethods.atproto_kem, w.previousKem);
    }
  });

  test(`staged move validation requires exactly ${name}`, async () => {
    const w = await world();
    const facts = plc.normalizeOp(w.previous);
    const rotationKeys = [w.user.did(), w.entryway.did()];
    const prev = String(await cidForCbor(w.previous));
    const validate = async (methods) =>
      validateStagedMove({
        operation: await plc.signOperation(
          {
            type: "plc_operation",
            prev,
            rotationKeys,
            verificationMethods: methods,
            alsoKnownAs: facts.alsoKnownAs,
            services: {
              atproto_pds: {
                type: "AtprotoPersonalDataServer",
                endpoint: pdsUrl,
              },
            },
          },
          w.user,
        ),
        predecessor: w.previous,
        endpoint: pdsUrl,
        handle,
        repositoryKey: w.repositoryKey,
        kemKey: pick(w),
        rotationKeys,
      });
    await validate(expectedMethods(w, pick(w)));
    // The previous host's key, a different key and (when the destination
    // holds one) an omission are all refused.
    for (const wrong of [
      w.previousKem,
      (await P256Keypair.create()).did(),
      ...(kemKey ? [undefined] : [w.destinationKem]),
    ])
      await assert.rejects(validate(expectedMethods(w, wrong)), {
        code: "InvalidPlcOperation",
      });
  });
}

test("a destination KEM key that is not a did:key is refused before signing", async () => {
  const w = await world();
  await assert.rejects(
    w.signer.signManagedMove(
      w.previous,
      { repositoryKey: w.repositoryKey, kemKey: "not-a-key" },
      pdsUrl,
      persist,
    ),
    { code: "InvalidPlcOperation" },
  );
});

test("the 0.6.0 IncorrectKemKey refusal is a stable completed PLC rejection", async (t) => {
  const target = "https://pds.example.test";
  const method = "com.atproto.identity.submitPlcOperation";
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const failure = async (url, nsid, status, body) => {
    globalThis.fetch = async () => Response.json(body, { status });
    try {
      await xrpc(url, nsid, { operation: {} });
    } catch (error) {
      return error;
    }
  };
  for (const message of [
    "Incorrect KEM key",
    "Operation would remove the KEM key",
  ])
    assert.deepEqual(
      rejectedPlcSubmission(
        await failure(target, method, 400, {
          error: "IncorrectKemKey",
          message,
        }),
        target,
        {},
      ),
      { status: 400, error: "IncorrectKemKey", reason: "incorrect-kem-key" },
    );
  for (const [url, nsid, status] of [
    ["https://other.example.test", method, 400],
    [target, "com.atproto.server.createAccount", 400],
    [target, method, 500],
  ])
    assert.equal(
      rejectedPlcSubmission(
        await failure(url, nsid, status, {
          error: "IncorrectKemKey",
          message: "Incorrect KEM key",
        }),
        target,
        {},
      ),
      null,
    );
});

// reserveKemKey: only a definite not-implemented answer reports "no KEM key".
const { ArrivalPdsClient } =
  await import("../../dist/src/pds/arrival-client.js");
const kemClient = (reply) =>
  new ArrivalPdsClient({
    endpoint: pdsUrl,
    did: "did:plc:abcdefghijklmnopqrstuvwx",
    fetch: async () => reply(),
  });
const noServiceAnswer = {
  error: "InvalidRequest",
  message: "No service configured for com.atproto.server.reserveKemKey",
};
for (const [name, reply] of [
  ["HTTP 501", () => Response.json({}, { status: 501 })],
  ["404", () => new Response("", { status: 404 })],
  [
    "MethodNotImplemented",
    () => Response.json({ error: "MethodNotImplemented" }, { status: 400 }),
  ],
  [
    "the literal 0.5.36 catch-all answer",
    () => Response.json(noServiceAnswer, { status: 400 }),
  ],
])
  test(`reserveKemKey reports no key for ${name}`, async () => {
    assert.equal(await kemClient(reply).reserveKemKey("did:plc:x"), undefined);
  });
test("reserveKemKey returns the reserved key", async () => {
  const kemKey = (await P256Keypair.create()).did();
  assert.equal(
    await kemClient(() => Response.json({ kemKey })).reserveKemKey("did:plc:x"),
    kemKey,
  );
});
test("reserveKemKey accepts a secp256k1 did:key", async () => {
  const kemKey = (await Secp256k1Keypair.create()).did();
  assert.equal(
    await kemClient(() => Response.json({ kemKey })).reserveKemKey("did:plc:x"),
    kemKey,
  );
});
// A well-formed Ed25519 did:key (multicodec 0xed01) matches the did:key shape
// but is not a key type signing supports.
const ed25519DidKey = `did:key:z${base58btc
  .encode(Uint8Array.from([0xed, 0x01, ...new Uint8Array(32).fill(7)]))
  .slice(1)}`;
for (const [name, reply] of [
  ["a 5xx", () => Response.json({}, { status: 503 })],
  [
    "a did:key that does not parse",
    () => Response.json({ kemKey: "did:key:z1" }),
  ],
  [
    "a well-formed Ed25519 did:key",
    () => Response.json({ kemKey: ed25519DidKey }),
  ],
  [
    "the same message for a different method",
    () =>
      Response.json(
        {
          ...noServiceAnswer,
          message:
            "No service configured for com.atproto.server.reserveSigningKey",
        },
        { status: 400 },
      ),
  ],
  [
    "400 InvalidRequest with another message",
    () =>
      Response.json(
        {
          error: "InvalidRequest",
          message: 'Input must have the property "did"',
        },
        { status: 400 },
      ),
  ],
  [
    "400 InvalidRequest with no message",
    () => Response.json({ error: "InvalidRequest" }, { status: 400 }),
  ],
  [
    "the right message with another code",
    () =>
      Response.json(
        { ...noServiceAnswer, error: "InvalidToken" },
        { status: 400 },
      ),
  ],
  ...[401, 403, 500, 502].map((status) => [
    `the right message with status ${status}`,
    () => Response.json(noServiceAnswer, { status }),
  ]),
  [
    "the message as a prefix of a longer string",
    () =>
      Response.json(
        {
          ...noServiceAnswer,
          message: `${noServiceAnswer.message} (app view)`,
        },
        { status: 400 },
      ),
  ],
  [
    "the message as a suffix of a longer string",
    () =>
      Response.json(
        { ...noServiceAnswer, message: `Error: ${noServiceAnswer.message}` },
        { status: 400 },
      ),
  ],
  [
    "the message in different case",
    () =>
      Response.json(
        { ...noServiceAnswer, message: noServiceAnswer.message.toLowerCase() },
        { status: 400 },
      ),
  ],
  [
    "401 AuthMissing",
    () =>
      Response.json(
        { error: "AuthMissing", message: "Missing auth" },
        { status: 401 },
      ),
  ],
  [
    "400 InvalidToken Bad token method",
    () =>
      Response.json(
        { error: "InvalidToken", message: "Bad token method" },
        { status: 400 },
      ),
  ],
  ["a non-JSON 400 body", () => new Response("No service", { status: 400 })],
  [
    "an array 400 body",
    () => Response.json([noServiceAnswer], { status: 400 }),
  ],
  ["an authorization refusal", () => Response.json({}, { status: 401 })],
  ["a body with no key", () => Response.json({})],
  ["a non-key value", () => Response.json({ kemKey: "nope" })],
])
  test(`reserveKemKey fails closed with AccountUnavailable on ${name}`, async () => {
    await assert.rejects(kemClient(reply).reserveKemKey("did:plc:x"), {
      code: "AccountUnavailable",
    });
  });
test("reserveKemKey does not swallow a network failure", async () => {
  await assert.rejects(
    kemClient(() => {
      throw new TypeError("fetch failed");
    }).reserveKemKey("did:plc:x"),
    TypeError,
  );
});

// installedKemKey: a 200 without `atproto_kem` means the destination holds
// none (a 0.5.x staged host); it is not the reserveKemKey rule and must not
// fail closed.
const credentialsClient = (verificationMethods) =>
  kemClient(() => Response.json({ verificationMethods }));
test("installedKemKey reports none when the credentials name no KEM key", async () => {
  assert.equal(
    await credentialsClient({
      atproto: (await Secp256k1Keypair.create()).did(),
    }).installedKemKey("Bearer x"),
    undefined,
  );
});
test("installedKemKey returns the key the credentials name", async () => {
  const atproto = (await Secp256k1Keypair.create()).did();
  const atproto_kem = (await P256Keypair.create()).did();
  assert.equal(
    await credentialsClient({ atproto, atproto_kem }).installedKemKey(
      "Bearer x",
    ),
    atproto_kem,
  );
});
for (const [name, atproto_kem] of [
  ["null", null],
  ["a number", 7],
])
  test(`installedKemKey fails closed with AccountUnavailable on ${name}`, async () => {
    await assert.rejects(
      credentialsClient({
        atproto: (await Secp256k1Keypair.create()).did(),
        atproto_kem,
      }).installedKemKey("Bearer x"),
      { code: "AccountUnavailable" },
    );
  });

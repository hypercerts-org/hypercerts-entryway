import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bytesToMultibase,
  P256Keypair,
  Secp256k1Keypair,
} from "@atproto/crypto";
import { cidForLex, encode } from "@atproto/lex-cbor";
import { ed25519 } from "@noble/curves/ed25519.js";
import { openToken } from "../../../dist/src/http/ucan/envelope.js";

const HEADERS = {
  EdDSA: "3401ed01ed011371",
  ES256K: "3401ec01e7011271",
  ES256: "3401ec0180241271",
};
const ORDERS = {
  ES256K: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  ES256: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
};

function ed25519Keypair() {
  const { secretKey, publicKey } = ed25519.keygen();
  const multikey = Uint8Array.from([0xed, 0x01, ...publicKey]);
  return {
    jwtAlg: "EdDSA",
    did: () => `did:key:${bytesToMultibase(multikey, "base58btc")}`,
    sign: async (message) => ed25519.sign(message, secretKey),
  };
}

const keypairs = [
  ed25519Keypair(),
  await Secp256k1Keypair.create(),
  await P256Keypair.create(),
];
const [edKey, secpKey] = keypairs;

const delegation = (issuer, overrides = {}) => ({
  iss: issuer.did(),
  aud: secpKey.did(),
  sub: issuer.did(),
  cmd: "/atproto/admin/read",
  pol: [["==", ".uri", "entryway:pds:host-a"]],
  nonce: new Uint8Array(16),
  exp: 1_900_000_000,
  ...overrides,
});

const invocation = (issuer, overrides = {}) => ({
  iss: issuer.did(),
  sub: edKey.did(),
  cmd: "/atproto/admin/read/get-account-info",
  args: { uri: "entryway:pds:host-a", input: { did: "did:plc:one" } },
  prf: [],
  nonce: new Uint8Array(12),
  exp: 1_900_000_000,
  ...overrides,
});

/** Signs whatever map it is given, and packs it by hand. */
async function envelope(issuer, signed) {
  const message = encode(signed);
  return Buffer.concat([
    Buffer.from("825840", "hex"),
    await issuer.sign(message),
    message,
  ]);
}

const signedMap = (issuer, payload, tag = "ucan/dlg@1.0.0") => ({
  h: Buffer.from(HEADERS[issuer.jwtAlg], "hex"),
  [tag]: payload,
});

const refuses = (bytes, reason) =>
  assert.rejects(openToken(bytes), (error) => {
    assert.equal(error.name, "UcanError");
    assert.equal(error.reason, reason);
    assert.equal(error.message, reason);
    assert.equal(error.cause, undefined);
    return true;
  });

for (const keypair of keypairs) {
  test(`a token signed with ${keypair.jwtAlg} verifies and any changed byte refuses it`, async () => {
    const payload = delegation(keypair);
    const bytes = await envelope(keypair, signedMap(keypair, payload));
    const token = await openToken(bytes);
    assert.deepEqual(token.payload, payload);
    assert.equal(
      token.cid,
      String(
        await cidForLex([bytes.subarray(3, 67), signedMap(keypair, payload)]),
      ),
    );
    const changedNonce = Buffer.from(bytes);
    changedNonce[bytes.indexOf(Buffer.alloc(16))] = 1;
    await refuses(changedNonce, "ucan_signature");
    const changedSignature = Buffer.from(bytes);
    changedSignature[10] ^= 1;
    await refuses(changedSignature, "ucan_signature");
  });

  test(`a header for another algorithm than the ${keypair.jwtAlg} key is refused`, async () => {
    for (const [algorithm, header] of Object.entries(HEADERS)) {
      if (algorithm === keypair.jwtAlg) continue;
      const signed = {
        ...signedMap(keypair, delegation(keypair)),
        h: Buffer.from(header, "hex"),
      };
      await refuses(await envelope(keypair, signed), "ucan_key_type");
    }
  });
}

test("a high-S signature is refused", async () => {
  for (const keypair of keypairs.slice(1)) {
    const bytes = await envelope(
      keypair,
      signedMap(keypair, delegation(keypair)),
    );
    const s = BigInt(`0x${bytes.subarray(35, 67).toString("hex")}`);
    const highS = (ORDERS[keypair.jwtAlg] - s).toString(16).padStart(64, "0");
    const malleated = Buffer.from(bytes);
    malleated.set(Buffer.from(highS, "hex"), 35);
    await openToken(bytes);
    await refuses(malleated, "ucan_signature");
  }
});

test("an Ed25519 key for which anyone can sign is refused", async () => {
  // The identity point: this one signature fits every message under it.
  const identity = Uint8Array.from([1, ...new Uint8Array(31)]);
  const signature = Uint8Array.from([...identity, ...new Uint8Array(32)]);
  assert.ok(ed25519.verify(signature, Buffer.from("any"), identity));
  const multikey = Uint8Array.from([0xed, 0x01, ...identity]);
  const did = `did:key:${bytesToMultibase(multikey, "base58btc")}`;
  const issuer = { jwtAlg: "EdDSA", did: () => did, sign: () => signature };
  await refuses(
    await envelope(issuer, signedMap(issuer, delegation(issuer))),
    "ucan_signature",
  );
});

test("an unknown signature header is refused", async () => {
  const unknown = [
    "",
    // The header of an accepted algorithm with another payload encoding.
    "3401ed01ed01135f",
    // P-384, and secp256k1 over an Ethereum message.
    "3401ec0181242071",
    "3401ec01e7011b91c30371",
    `${HEADERS.EdDSA}00`,
  ];
  for (const header of unknown) {
    const signed = {
      ...signedMap(edKey, delegation(edKey)),
      h: Buffer.from(header, "hex"),
    };
    await refuses(await envelope(edKey, signed), "ucan_algorithm");
  }
});

test("another key, tag or shape in the envelope is refused", async () => {
  const payload = delegation(edKey);
  const signed = signedMap(edKey, payload);
  const shapes = [
    { ...signed, extra: 1 },
    { ...signed, "ucan/inv@1.0.0": invocation(edKey) },
    { h: signed.h },
    { "ucan/dlg@1.0.0": payload },
    { ...signed, h: "3401ed01ed011371" },
    signedMap(edKey, payload, "ucan/dlg@1.0.0-rc.1"),
    signedMap(edKey, payload, "ucan/rev@1.0.0-rc.1"),
  ];
  for (const shape of shapes)
    await refuses(await envelope(edKey, shape), "ucan_envelope");
  const signature = await edKey.sign(encode(signed));
  for (const token of [
    [signature],
    [signature, signed, 1],
    signed,
    ["", signed],
  ])
    await refuses(encode(token), "ucan_envelope");
});

test("a payload with an unknown, missing or mistyped field is refused", async () => {
  const without = (payload, name) => {
    const { [name]: _, ...rest } = payload;
    return rest;
  };
  const plain = delegation(edKey);
  const delegations = [
    ...Object.keys(plain).map((name) => without(plain, name)),
    ...[
      { facts: 1 },
      { constructor: 1 },
      { valueOf: 1 },
      { pol: {} },
      { nonce: "text" },
      { exp: "1900000000" },
      { exp: 2n ** 60n },
      { nbf: null },
      { meta: [] },
      { cmd: "" },
      { cmd: "/" },
      { cmd: "atproto/admin" },
      { cmd: "/atproto/admin/" },
      { cmd: "/atproto//admin" },
      { cmd: "/atproto/Admin" },
    ].map((overrides) => ({ ...plain, ...overrides })),
  ];
  for (const payload of delegations)
    await refuses(
      await envelope(edKey, signedMap(edKey, payload)),
      "ucan_payload",
    );
  const call = invocation(edKey);
  const invocations = [
    ...Object.keys(call).map((name) => without(call, name)),
    ...[
      { nbf: 1 },
      { meta: { note: "text" } },
      { sub: null },
      { nonce: new Uint8Array(11) },
      { prf: ["bafyreigh2akiscaildc"] },
      { prf: [{ "/": "bafyreigh2akiscaildc" }] },
      { args: { ...call.args, extra: 1 } },
      { args: { uri: call.args.uri } },
      { cause: call.nonce },
      { args: { ...call.args, uri: 1 } },
    ].map((overrides) => ({ ...call, ...overrides })),
  ];
  for (const payload of invocations)
    await refuses(
      await envelope(edKey, signedMap(edKey, payload, "ucan/inv@1.0.0")),
      "ucan_payload",
    );
});

test("only a plain did:key of a supported type is accepted", async () => {
  const multikey = edKey.did().slice("did:key:".length);
  const rsa = Uint8Array.from([0x85, 0x24, ...new Uint8Array(32).fill(7)]);
  const shortKey = Uint8Array.from([0xed, 0x01, ...new Uint8Array(31).fill(7)]);
  const dids = [
    "did:web:example.com",
    `${edKey.did()}#${multikey}`,
    `${edKey.did()} `,
    `did:key:${bytesToMultibase(rsa, "base58btc")}`,
    `did:key:${bytesToMultibase(shortKey, "base58btc")}`,
    `did:key:z${"1".repeat(5000)}`,
    `did:key:${bytesToMultibase(Uint8Array.from([0xed, 0x01, ...new Uint8Array(32)]), "base64url")}`,
  ];
  for (const did of dids)
    for (const field of ["iss", "aud", "sub"])
      await refuses(
        await envelope(
          edKey,
          signedMap(edKey, delegation(edKey, { [field]: did })),
        ),
        "ucan_did",
      );
});

test("bytes that are not canonical are refused though they were signed", async () => {
  const signed = signedMap(edKey, delegation(edKey));
  const message = Buffer.from(encode(signed));
  const seal = async (bytes) =>
    Buffer.concat([
      Buffer.from("825840", "hex"),
      await edKey.sign(bytes),
      bytes,
    ]);
  await openToken(await seal(message));

  // The same two entries with the tag before the header.
  const header = message.subarray(1, 12);
  assert.equal(header.toString("hex"), `616848${HEADERS.EdDSA}`);
  const reordered = Buffer.concat([
    message.subarray(0, 1),
    message.subarray(12),
    header,
  ]);
  await refuses(await seal(reordered), "ucan_noncanonical");

  // The policy as a list of indefinite length.
  const start = message.indexOf(Buffer.from("63706f6c81", "hex")) + 4;
  const statement = encode(["==", ".uri", "entryway:pds:host-a"]);
  assert.equal(message.subarray(start + 1).indexOf(Buffer.from(statement)), 0);
  const end = start + 1 + statement.length;
  const indefinite = Buffer.concat([
    message.subarray(0, start),
    Buffer.from([0x9f]),
    message.subarray(start + 1, end),
    Buffer.from([0xff]),
    message.subarray(end),
  ]);
  await refuses(await seal(indefinite), "ucan_noncanonical");

  // The expiry as a float of the same value.
  const expiry = encode(1_900_000_000);
  const at = message.indexOf(expiry);
  const float = Buffer.alloc(9, 0xfb);
  float.writeDoubleBE(1_900_000_000, 1);
  const floating = Buffer.concat([
    message.subarray(0, at),
    float,
    message.subarray(at + expiry.length),
  ]);
  await refuses(await seal(floating), "ucan_noncanonical");
});

test("a key that would become a prototype is refused", async () => {
  const input = JSON.parse('{"__proto__":{"did":"did:plc:one"}}');
  assert.deepEqual(Object.keys(input), ["__proto__"]);
  const payload = invocation(edKey, { args: { uri: "entryway", input } });
  const signed = signedMap(edKey, payload, "ucan/inv@1.0.0");
  await refuses(await envelope(edKey, signed), "ucan_noncanonical");
});

test("a text that the decoder would change is refused", async () => {
  const signedInput = async (input) => {
    const payload = invocation(edKey, { args: { uri: "entryway", input } });
    const message = encode(signedMap(edKey, payload, "ucan/inv@1.0.0"));
    return Buffer.from(message);
  };
  const seal = async (message) =>
    Buffer.concat([
      Buffer.from("825840", "hex"),
      await edKey.sign(message),
      message,
    ]);
  const plain = await signedInput({ q: "\ufeffa" });
  await refuses(await seal(plain), "ucan_noncanonical");

  // The encoder writes no such object, so it is made from one with other names.
  const message = await signedInput({ "!": "a", bytes: "a" });
  await openToken(await seal(message));
  const at = message.indexOf(Buffer.from("6121", "hex"));
  assert.ok(at > 0);
  message.write("/", at + 1);
  await refuses(await seal(message), "ucan_noncanonical");
});

test("a value nested too deeply is refused", async () => {
  const nested = (levels) => {
    let value = 1;
    for (let level = 0; level < levels; level++) value = [value];
    return value;
  };
  // The policy is the fourth level of the envelope.
  const token = (levels) =>
    envelope(
      edKey,
      signedMap(edKey, delegation(edKey, { pol: nested(levels) })),
    );
  await openToken(await token(61));
  await refuses(await token(62), "ucan_too_deep");
  // The decoder gives up on this one, and the encoder never sees the next: it
  // ends in a float, which would not be canonical either.
  await refuses(Buffer.alloc(60_000, 0x81), "ucan_noncanonical");
  await refuses(
    Buffer.concat([
      Buffer.alloc(100, 0x81),
      Buffer.from("fb3ff0000000000000", "hex"),
    ]),
    "ucan_too_deep",
  );
});

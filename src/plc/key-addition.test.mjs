import assert from "node:assert/strict";
import test from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import { readSignedHead } from "../../dist/src/plc/observations.js";
import { keyAdditionFor } from "../../dist/src/plc/key-addition.js";
import { Secp256k1MigrationPlcSigner } from "../../dist/src/plc/signing.js";

const ENDPOINT = "https://pds.example.test";

async function keys(count) {
  const pairs = await Promise.all(
    Array.from({ length: count }, () =>
      Secp256k1Keypair.create({ exportable: true }),
    ),
  );
  return pairs;
}

async function headWith(rotationKeys, signer, overrides = {}) {
  const signingKey = await Secp256k1Keypair.create();
  const { op } = await (async () => {
    const unsigned = plc.formatAtprotoOp({
      signingKey: signingKey.did(),
      rotationKeys,
      handle: "alice.example.test",
      pds: ENDPOINT,
      prev: null,
      ...overrides,
    });
    const signed = await plc.signOperation(unsigned, signer);
    return { op: signed };
  })();
  return op;
}

async function fixtureKeys() {
  const [pds, hot, recovery] = await keys(3);
  return {
    pds,
    hot,
    recovery,
    input: {
      endpoint: ENDPOINT,
      hotKey: hot.did(),
      recoveryKey: recovery.did(),
    },
  };
}

test("a head with only the PDS key gets recovery then hot, after it", async () => {
  const { pds, hot, recovery, input } = await fixtureKeys();
  const head = await headWith([pds.did()], pds);
  const addition = keyAdditionFor(head, input);
  assert.equal(addition.kind, "sign");
  assert.deepEqual(addition.rotationKeys, [
    pds.did(),
    recovery.did(),
    hot.did(),
  ]);
});

test("recovery goes directly before an already listed hot key", async () => {
  const { pds, hot, recovery, input } = await fixtureKeys();
  const head = await headWith([pds.did(), hot.did()], pds);
  assert.deepEqual(keyAdditionFor(head, input).rotationKeys, [
    pds.did(),
    recovery.did(),
    hot.did(),
  ]);
});

test("a listed recovery key gets the hot key appended", async () => {
  const { pds, hot, recovery, input } = await fixtureKeys();
  const head = await headWith([pds.did(), recovery.did()], pds);
  assert.deepEqual(keyAdditionFor(head, input).rotationKeys, [
    pds.did(),
    recovery.did(),
    hot.did(),
  ]);
});

test("both keys listed, in any order, is already verified", async () => {
  const { pds, hot, recovery, input } = await fixtureKeys();
  for (const order of [
    [pds.did(), recovery.did(), hot.did()],
    [hot.did(), pds.did(), recovery.did()],
  ])
    assert.deepEqual(keyAdditionFor(await headWith(order, pds), input), {
      kind: "verified",
    });
});

test("the limit of five keys is reached but never exceeded", async () => {
  const { pds, input } = await fixtureKeys();
  const [a, b, c] = await keys(3);
  const three = await headWith([pds.did(), a.did(), b.did()], pds);
  assert.equal(keyAdditionFor(three, input).rotationKeys.length, 5);
  const four = await headWith([pds.did(), a.did(), b.did(), c.did()], pds);
  assert.deepEqual(keyAdditionFor(four, input), {
    kind: "excluded",
    reason: "too-many-rotation-keys",
  });
});

test("an identity hosted elsewhere or tombstoned is left alone", async () => {
  const { pds, input } = await fixtureKeys();
  const elsewhere = await headWith([pds.did()], pds, {
    pds: "https://other.example.test",
  });
  assert.deepEqual(keyAdditionFor(elsewhere, input), {
    kind: "excluded",
    reason: "points-elsewhere",
  });
  const tombstone = await plc.signOperation(
    {
      type: "plc_tombstone",
      prev: "bafyreib2rxk3rybk3aobmv5cjuql3bm2twh4jo5uxgf5kpqcsgz7soitae",
    },
    pds,
  );
  assert.deepEqual(keyAdditionFor(tombstone, input), {
    kind: "excluded",
    reason: "tombstoned",
  });
});

test("a legacy create operation is understood", async () => {
  const { pds, hot, recovery, input } = await fixtureKeys();
  const [repoKey] = await keys(1);
  const legacy = await plc.signOperation(
    {
      type: "create",
      signingKey: repoKey.did(),
      recoveryKey: pds.did(),
      handle: "alice.example.test",
      service: ENDPOINT,
      prev: null,
    },
    pds,
  );
  const addition = keyAdditionFor(legacy, input);
  assert.equal(addition.kind, "sign");
  // A legacy operation lists its recovery key, then its signing key.
  assert.deepEqual(addition.rotationKeys, [
    pds.did(),
    repoKey.did(),
    recovery.did(),
    hot.did(),
  ]);
});

test("the signed addition changes only the rotation keys, prev and signature", async () => {
  const { pds, hot, input } = await fixtureKeys();
  const head = await headWith([pds.did()], pds);
  const addition = keyAdditionFor(head, input);
  const signer = await Secp256k1MigrationPlcSigner.fromHex(
    Buffer.from(await hot.export()).toString("hex"),
  );
  // The hot key is not listed yet, so only the PDS key can sign the first addition.
  await assert.rejects(
    signer.signKeyAddition(head, addition.rotationKeys, async () => {}),
    { code: "AuthorityNotDelegated" },
  );
  const pdsSigner = await Secp256k1MigrationPlcSigner.fromHex(
    Buffer.from(await pds.export()).toString("hex"),
  );
  let persisted;
  const operation = await pdsSigner.signKeyAddition(
    head,
    addition.rotationKeys,
    async (_signed, _facts, cid) => {
      persisted = cid;
    },
  );
  const before = plc.normalizeOp(head);
  const after = plc.normalizeOp(operation);
  assert.deepEqual(after.rotationKeys, addition.rotationKeys);
  assert.deepEqual(
    { ...after, rotationKeys: null, prev: null, sig: null },
    { ...before, rotationKeys: null, prev: null, sig: null },
  );
  assert.ok(persisted);
});

test("readSignedHead returns the signed head of a directory audit log", async () => {
  const { pds } = await fixtureKeys();
  const genesis = await headWith([pds.did()], pds);
  const did = await plc.didForCreateOp(genesis);
  const { sig: _signature, ...facts } = plc.normalizeOp(genesis);
  const update = await plc.signOperation(
    {
      ...facts,
      prev: String(await cidForCbor(genesis)),
      alsoKnownAs: ["at://renamed.example.test"],
    },
    pds,
  );
  const entry = async (operation) => ({
    did,
    operation,
    cid: String(await cidForCbor(operation)),
    nullified: false,
    createdAt: new Date().toISOString(),
  });
  const client = {
    url: "https://plc.example.test",
    getAuditableLog: async () => [await entry(genesis), await entry(update)],
  };
  const head = await readSignedHead(client, did);
  assert.deepEqual(head, update);
});

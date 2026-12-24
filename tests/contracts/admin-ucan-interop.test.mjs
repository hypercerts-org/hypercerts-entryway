import assert from "node:assert/strict";
import test from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import { encode } from "@atproto/lex-cbor";
import { ECDSASigner } from "iso-signatures/signers/ecdsa.js";
import { EdDSASigner } from "iso-signatures/signers/eddsa.js";
import { ES256KSigner } from "iso-signatures/signers/es256k.js";
import { verifier as ecdsa } from "iso-signatures/verifiers/ecdsa.js";
import { verifier as eddsa } from "iso-signatures/verifiers/eddsa.js";
import { Resolver } from "iso-signatures/verifiers/resolver.js";
import { Delegation } from "iso-ucan/delegation";
import { Invocation } from "iso-ucan/invocation";
import { verifyInvocation } from "../../dist/src/http/ucan/chain.js";
import { signToken } from "../../dist/src/http/ucan/envelope.js";

const verifierResolver = new Resolver({ ...eddsa, ...ecdsa });
const COMMAND = "/atproto/admin/read/get-account-info";
const HOST = "entryway:pds:host-a";
const input = { did: "did:plc:one" };
const now = () => Math.floor(Date.now() / 1000);

const pack = (...tokens) => {
  const sorted = tokens.map(({ bytes }) => bytes).sort(Buffer.compare);
  const content = encode({ "ctn-v1": sorted });
  return `C${Buffer.from(content).toString("base64url")}`;
};

const verify = (bearer, rootDid, expected = {}) =>
  verifyInvocation(bearer, {
    command: COMMAND,
    input,
    now: Date.now(),
    rootDid,
    ...expected,
  });

const invoke = (iss, sub, prf, overrides = {}) =>
  Invocation.create({
    iss,
    sub,
    prf,
    cmd: COMMAND,
    args: { uri: HOST, input },
    exp: now() + 120,
    verifierResolver,
    ...overrides,
  });

const signers = {
  Ed25519: () => EdDSASigner.generate(),
  secp256k1: () => ES256KSigner.generate(),
  "P-256": () => ECDSASigner.generate("P-256"),
};

for (const [name, generate] of Object.entries(signers))
  test(`a chain that iso-ucan signs with ${name} keys verifies here`, async () => {
    const [root, delegate, invoker] = await Promise.all([
      generate(),
      generate(),
      generate(),
    ]);
    const rootDelegation = await Delegation.create({
      iss: root,
      aud: delegate.did,
      sub: root.did,
      cmd: "/atproto/admin",
      pol: [["==", ".uri", HOST]],
      exp: now() + 3600,
      meta: { group: "group-a" },
    });
    const narrower = await Delegation.create({
      iss: delegate,
      aud: invoker.did,
      sub: root.did,
      cmd: "/atproto/admin/read",
      pol: [["like", ".input.did", "did:plc:*"]],
      exp: now() + 600,
      nbf: now() - 10,
    });
    const invocation = await invoke(invoker, root.did, [
      rootDelegation,
      narrower,
    ]);
    const bearer = pack(rootDelegation, narrower, invocation);
    assert.deepEqual(await verify(bearer, root.did), {
      rootCid: rootDelegation.cid.toString(),
      invocationCid: invocation.cid.toString(),
      hostUri: HOST,
      invokerDid: invoker.did,
      rootAudience: delegate.did,
      rootCommand: "/atproto/admin",
    });
  });

test("an Invocation with the lifetime that iso-ucan gives by default verifies though its clock is ahead", async () => {
  const [root, invoker] = await Promise.all([
    EdDSASigner.generate(),
    EdDSASigner.generate(),
  ]);
  const delegation = await Delegation.create({
    iss: root,
    aud: invoker.did,
    sub: root.did,
    cmd: COMMAND,
    pol: [],
    exp: now() + 3600,
  });
  const invocation = await invoke(invoker, root.did, [delegation], {
    exp: undefined,
  });
  const { invokerDid } = await verify(pack(delegation, invocation), root.did, {
    now: Date.now() - 30_000,
  });
  assert.equal(invokerDid, invoker.did);
});

test("a root Delegation that this encoder signs validates in iso-ucan and starts a chain there", async () => {
  const root = await Secp256k1Keypair.create();
  const [delegate, invoker] = await Promise.all([
    EdDSASigner.generate(),
    EdDSASigner.generate(),
  ]);
  const payload = {
    iss: root.did(),
    aud: delegate.did,
    sub: root.did(),
    cmd: "/atproto/admin/read",
    pol: [["==", ".uri", HOST]],
    nonce: crypto.getRandomValues(new Uint8Array(16)),
    exp: now() + 3600,
    meta: { group: "group-a" },
  };
  const issued = await signToken({ tag: "ucan/dlg@1.0.0", payload }, root);

  const received = await Delegation.from({
    bytes: issued.bytes,
    verifierResolver,
  });
  assert.equal(await received.validate({ verifierResolver }), true);
  assert.equal(received.cid.toString(), issued.cid);
  assert.deepEqual(received.envelope.payload, payload);

  const narrower = await Delegation.create({
    iss: delegate,
    aud: invoker.did,
    sub: root.did(),
    cmd: COMMAND,
    pol: [["==", ".input.did", input.did]],
    exp: now() + 600,
  });
  const invocation = await invoke(invoker, root.did(), [received, narrower]);
  const proofs = new Map(
    [received, narrower].map((proof) => [proof.cid.toString(), proof]),
  );
  const accepted = await Invocation.from({
    bytes: invocation.bytes,
    verifierResolver,
    resolveProof: async (cid) => proofs.get(cid.toString()),
  });
  assert.equal(accepted.delegations.length, 2);

  const verified = await verify(pack(issued, narrower, invocation), root.did());
  assert.equal(verified.rootCid, issued.cid);
  assert.equal(verified.rootAudience, delegate.did);
});

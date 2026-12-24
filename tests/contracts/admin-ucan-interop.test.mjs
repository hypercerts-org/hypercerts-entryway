import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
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
import { UcanRootSigner } from "../../dist/src/http/ucan/root-signer.js";

const verifierResolver = new Resolver({ ...eddsa, ...ecdsa });
const rootSigner = await UcanRootSigner.fromHex(
  randomBytes(32).toString("hex"),
);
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

for (const [name, generate] of Object.entries(signers))
  test(`a grant that Entryway signs for a ${name} key validates in iso-ucan and starts a chain here and there`, async () => {
    const [delegate, invoker] = await Promise.all([generate(), generate()]);
    const issued = await rootSigner.signRootDelegation({
      audienceDid: delegate.did,
      command: "/atproto/admin/read",
      hostId: "host-a",
      groupId: "group-a",
      expiresAt: Date.now() + 3_600_000,
    });
    const received = await Delegation.from({
      bytes: issued.bytes,
      verifierResolver,
    });
    assert.equal(await received.validate({ verifierResolver }), true);
    assert.equal(received.cid.toString(), issued.cid);
    assert.equal(received.iss, rootSigner.did());
    assert.equal(received.sub, rootSigner.did());
    assert.equal(received.aud, delegate.did);
    assert.equal(received.cmd, "/atproto/admin/read");
    assert.deepEqual(received.pol, [["==", ".uri", HOST]]);

    const narrower = await Delegation.create({
      iss: delegate,
      aud: invoker.did,
      sub: rootSigner.did(),
      cmd: COMMAND,
      pol: [["==", ".input.did", input.did]],
      exp: now() + 600,
    });
    const invocation = await invoke(invoker, rootSigner.did(), [
      received,
      narrower,
    ]);
    const proofs = new Map(
      [received, narrower].map((proof) => [proof.cid.toString(), proof]),
    );
    const accepted = await Invocation.from({
      bytes: invocation.bytes,
      verifierResolver,
      resolveProof: async (cid) => proofs.get(cid.toString()),
    });
    assert.equal(accepted.delegations.length, 2);

    const verified = await verify(
      pack(issued, narrower, invocation),
      rootSigner.did(),
    );
    assert.equal(verified.rootCid, issued.cid);
    assert.equal(verified.rootAudience, delegate.did);
    assert.equal(verified.invokerDid, invoker.did);
  });

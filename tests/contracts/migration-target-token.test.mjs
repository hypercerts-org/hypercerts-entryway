import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPair, exportJWK, jwtVerify, decodeJwt } from "jose";
import { createTargetAccessTokenSigner } from "../../dist/src/pds/access-token.js";
test("target token signer exposes only public custody metadata and pins audience", async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256K", {
    extractable: true,
  });
  const privateJwk = await exportJWK(privateKey);
  const signer = await createTargetAccessTokenSigner({
    privateJwk,
    issuer: "https://entryway.test",
    audience: "did:web:target.test",
  });
  const signed = await signer.sign("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa");
  const verified = await jwtVerify(signed, publicKey, {
    issuer: "https://entryway.test",
    audience: "did:web:target.test",
  });
  assert.equal(verified.payload.sub, "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(verified.payload.scope, "com.atproto.access");
  assert.equal(signer.publicInventoryItem.purpose, "oauth-issuer");
  assert.ok(!JSON.stringify(signer.publicInventoryItem).includes(privateJwk.d));
});

test("target token lasts exactly 60 seconds even when the clock crosses a second between reads", async (t) => {
  const { privateKey, publicKey } = await generateKeyPair("ES256K", {
    extractable: true,
  });
  const signer = await createTargetAccessTokenSigner({
    privateJwk: await exportJWK(privateKey),
    issuer: "https://entryway.test",
    audience: "did:web:target.test",
  });
  const RealDate = Date;
  let now = 1700000000999;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [(now += 1000)]));
    }
    static now() {
      return (now += 1000);
    }
  };
  t.after(() => {
    globalThis.Date = RealDate;
  });
  const signed = await signer.sign("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa");
  globalThis.Date = RealDate;
  const { iat } = decodeJwt(signed);
  const { payload } = await jwtVerify(signed, publicKey, {
    currentDate: new RealDate(iat * 1000),
  });
  assert.equal(payload.exp - payload.iat, 60);
});

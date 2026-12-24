import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { cidForLex, decode } from "@atproto/lex-cbor";
import { verifyInvocation } from "../../../dist/src/http/ucan/chain.js";
import {
  readContainer,
  writeContainer,
} from "../../../dist/src/http/ucan/container.js";
import { openToken, signToken } from "../../../dist/src/http/ucan/envelope.js";
import {
  pdsUri,
  UcanRootSigner,
} from "../../../dist/src/http/ucan/root-signer.js";

const NOW = 1_800_000_000_000;
const COMMAND = "/atproto/admin/read/get-account-info";
const exported = await Secp256k1Keypair.create({ exportable: true });
const hex = Buffer.from(await exported.export()).toString("hex");
const signer = await UcanRootSigner.fromHex(hex);
const delegate = await P256Keypair.create();

const grant = (overrides = {}) => ({
  audienceDid: delegate.did(),
  command: "/atproto/admin/read",
  hostId: "host-a",
  expiresAt: NOW + 3_600_999,
  ...overrides,
});

test("a root Delegation says what was granted and nothing more", async () => {
  assert.equal(signer.did(), exported.did());
  const { bytes, cid } = await signer.signRootDelegation(
    grant({ groupId: "group-a" }),
  );
  const token = await openToken(bytes);
  const { nonce, ...payload } = token.payload;
  assert.equal(token.cid, cid);
  assert.equal(token.tag, "ucan/dlg@1.0.0");
  assert.equal(nonce.length, 16);
  assert.deepEqual(payload, {
    iss: signer.did(),
    sub: signer.did(),
    aud: delegate.did(),
    cmd: "/atproto/admin/read",
    pol: [["==", ".uri", "entryway:pds:host-a"]],
    exp: NOW / 1000 + 3600,
    meta: { group: "group-a" },
  });
  for (const groupId of [undefined, null]) {
    const alone = await signer.signRootDelegation(grant({ groupId }));
    assert.ok(!("meta" in (await openToken(alone.bytes)).payload));
    assert.notEqual(alone.cid, cid);
  }
});

test("each Delegation of a packed grant starts a chain for its own command and PDS", async () => {
  const commands = [COMMAND, "/atproto/admin/moderation"];
  const issued = await Promise.all(
    commands.map((command) => signer.signRootDelegation(grant({ command }))),
  );
  const packed = readContainer(
    writeContainer(issued.map(({ bytes }) => bytes)),
  );
  const cids = await Promise.all(
    packed.map(async (bytes) => (await openToken(bytes)).cid),
  );
  assert.deepEqual(new Set(cids), new Set(issued.map(({ cid }) => cid)));

  const [root] = issued;
  const invoke = async (command, hostId) => {
    const invocation = await signToken(
      {
        tag: "ucan/inv@1.0.0",
        payload: {
          iss: delegate.did(),
          sub: signer.did(),
          cmd: command,
          args: { uri: pdsUri(hostId), input: {} },
          prf: [await cidForLex(decode(root.bytes))],
          nonce: new Uint8Array(12),
          exp: NOW / 1000 + 60,
        },
      },
      delegate,
    );
    return verifyInvocation(writeContainer([root.bytes, invocation.bytes]), {
      command,
      input: {},
      now: NOW,
      rootDid: signer.did(),
    });
  };
  const verified = await invoke(COMMAND, "host-a");
  assert.equal(verified.rootCid, root.cid);
  assert.equal(verified.rootCommand, COMMAND);
  assert.equal(verified.hostUri, pdsUri("host-a"));
  await assert.rejects(invoke(COMMAND, "host-b"), { reason: "ucan_policy" });
  await assert.rejects(invoke(commands[1], "host-a"), {
    reason: "ucan_not_covered",
  });
});

test("nothing is signed that would not verify", async () => {
  for (const audienceDid of [
    "did:plc:delegate",
    `${delegate.did()}#key`,
    "did:key:zInvalid",
    "",
  ])
    await assert.rejects(signer.signRootDelegation(grant({ audienceDid })), {
      name: "UcanError",
      reason: "ucan_did",
    });
  for (const [name, value] of [
    ["command", "/"],
    ["expiresAt", Number.NaN],
  ])
    await assert.rejects(signer.signRootDelegation(grant({ [name]: value })));
});

test("the signer does not show its key", () => {
  const shown = [
    JSON.stringify(signer),
    inspect(signer, { showHidden: true, depth: 10 }),
    ...Reflect.ownKeys(signer).map(String),
  ].join("\n");
  assert.ok(!shown.includes(hex));
  assert.deepEqual(Reflect.ownKeys(signer), []);
});

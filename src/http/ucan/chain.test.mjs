import assert from "node:assert/strict";
import { test } from "node:test";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { cidForLex, decode } from "@atproto/lex-cbor";
import {
  INVOCATION_REPLAY_MS,
  verifyInvocation,
} from "../../../dist/src/http/ucan/chain.js";
import { writeContainer } from "../../../dist/src/http/ucan/container.js";
import { signToken } from "../../../dist/src/http/ucan/envelope.js";

const NOW = 1_800_000_000;
const COMMAND = "/atproto/admin/read/get-account-info";
const HOST = "entryway:pds:host-a";
const input = { did: "did:plc:one", include: ["a", "b"] };

const [root, first, second, invoker, stranger] = await Promise.all([
  Secp256k1Keypair.create(),
  P256Keypair.create(),
  Secp256k1Keypair.create(),
  P256Keypair.create(),
  Secp256k1Keypair.create(),
]);

/** A chain of three from the root to the invoker, each narrower. */
const links = () => [
  {
    signer: root,
    aud: first.did(),
    cmd: "/atproto/admin",
    pol: [["==", ".uri", HOST]],
    meta: { group: "group-a" },
  },
  {
    signer: first,
    aud: second.did(),
    cmd: "/atproto/admin/read",
    pol: [["like", ".input.did", "did:plc:*"]],
    nbf: NOW - 10,
  },
  {
    signer: second,
    aud: invoker.did(),
    cmd: COMMAND,
    pol: [["==", ".input.did", "did:plc:one"]],
  },
];

async function sign(chain, call = {}, { prf } = {}) {
  const proofs = [];
  for (const [index, { signer, ...overrides }] of chain.entries())
    proofs.push(
      await signToken(
        {
          tag: "ucan/dlg@1.0.0",
          payload: {
            iss: signer.did(),
            sub: root.did(),
            nonce: new Uint8Array(16).fill(index),
            exp: NOW + 3600,
            ...overrides,
          },
        },
        signer,
      ),
    );
  const cids = await Promise.all(
    proofs.map(({ bytes }) => cidForLex(decode(bytes))),
  );
  const { signer = invoker, ...overrides } = call;
  const invocation = await signToken(
    {
      tag: "ucan/inv@1.0.0",
      payload: {
        iss: signer.did(),
        sub: root.did(),
        cmd: COMMAND,
        args: { uri: HOST, input },
        prf: prf ? prf(cids) : cids,
        nonce: new Uint8Array(12),
        exp: NOW + 300,
        ...overrides,
      },
    },
    signer,
  );
  return {
    proofs,
    invocation,
    bearer: writeContainer([...proofs, invocation].map(({ bytes }) => bytes)),
  };
}

const verify = (bearer, expected = {}) =>
  verifyInvocation(bearer, {
    command: COMMAND,
    input,
    now: NOW * 1000,
    rootDid: root.did(),
    ...expected,
  });

const accepts = async (chain, call, options, expected) =>
  verify((await sign(chain, call, options)).bearer, expected);

const refuses = async (reason, chain, call, options, expected) =>
  assert.rejects(accepts(chain, call, options, expected), {
    name: "UcanError",
    reason,
  });

/** The valid chain with one link changed. */
const altered = (index, overrides) =>
  links().map((link, at) => (at === index ? { ...link, ...overrides } : link));

test("a chain of three verifies and names its ends", async () => {
  const { bearer, proofs, invocation } = await sign(links());
  assert.deepEqual(await verify(bearer), {
    rootCid: proofs[0].cid,
    invocationCid: invocation.cid,
    hostUri: HOST,
    invokerDid: invoker.did(),
    rootAudience: first.did(),
    rootCommand: "/atproto/admin",
  });
  await accepts([{ ...links()[0], aud: invoker.did() }]);
});

test("a link that its predecessor did not name is refused", async () => {
  await refuses("ucan_alignment", altered(1, { signer: stranger }));
  await refuses("ucan_alignment", altered(0, { aud: stranger.did() }));
  await refuses("ucan_alignment", links(), { signer: stranger });
});

test("another subject is refused in every token", async () => {
  for (const index of [0, 1, 2])
    for (const sub of [stranger.did(), null])
      await refuses("ucan_link_subject", altered(index, { sub }));
  await refuses("ucan_subject", links(), { sub: stranger.did() });
});

test("the subject of the Invocation is checked before any signature", async () => {
  const { proofs, invocation } = await sign(links());
  const forged = [...proofs, invocation].map(({ bytes }) => {
    const copy = Buffer.from(bytes);
    copy[10] ^= 1;
    return copy;
  });
  const bearer = writeContainer(forged);
  await assert.rejects(verify(bearer), { reason: "ucan_signature" });
  await assert.rejects(verify(bearer, { rootDid: stranger.did() }), {
    reason: "ucan_subject",
    rootCid: undefined,
  });
});

test("a root that another key issued is refused", async () => {
  await refuses("ucan_root", altered(0, { signer: stranger }));
  await refuses("ucan_root", links().slice(1));
});

test("a command wider than or beside the one before it is refused", async () => {
  const read = { ...links()[0], cmd: "/atproto/admin/read" };
  for (const cmd of ["/atproto", "/atproto/admin/readx", "/other"]) {
    const call = { cmd };
    const expected = { command: cmd };
    // Nothing else is wrong: the later parts keep to the command of the link.
    await refuses(
      "ucan_widened",
      [read, { signer: first, aud: invoker.did(), cmd, pol: [] }],
      call,
      {},
      expected,
    );
    await refuses(
      "ucan_not_covered",
      [{ ...read, aud: invoker.did() }],
      call,
      {},
      expected,
    );
  }
});

test("a link outside its time is refused", async () => {
  for (const index of [0, 1, 2]) {
    await accepts(altered(index, { exp: NOW - 60 }));
    await refuses("ucan_expired", altered(index, { exp: NOW - 61 }));
    await accepts(altered(index, { nbf: NOW + 60 }));
    await refuses("ucan_not_yet_valid", altered(index, { nbf: NOW + 61 }));
    await refuses("ucan_lifetime", altered(index, { exp: null }));
  }
});

test("an Invocation lives at most 300 seconds, by a clock at most 60 seconds ahead", async () => {
  await accepts(links(), { exp: NOW + 360 });
  await refuses("ucan_lifetime", links(), { exp: NOW + 361 });
  await refuses("ucan_lifetime", links(), { exp: null });
  await accepts(links(), { exp: NOW });
  await refuses("ucan_expired", links(), { exp: NOW - 1 });
  await accepts(links(), { iat: NOW + 60 });
  await refuses("ucan_not_yet_valid", links(), { iat: NOW + 61 });
});

test("the proofs are one to five Delegations, each presented once", async () => {
  const relay = { signer: first, aud: first.did(), cmd: COMMAND, pol: [] };
  const chain = (length) => [
    links()[0],
    ...Array.from({ length: length - 2 }, () => relay),
    { ...relay, aud: invoker.did() },
  ];
  await accepts(chain(5));
  await refuses("ucan_container_count", chain(6));
  await refuses("ucan_proofs", [], { signer: root });
  await refuses(
    "ucan_proofs",
    links(),
    {},
    { prf: ([a, b, c]) => [a, b, b, c] },
  );
  const absent = await cidForLex("absent");
  await refuses(
    "ucan_proofs",
    links(),
    {},
    { prf: ([a, b]) => [a, b, absent] },
  );
  await refuses("ucan_root", links(), {}, { prf: (cids) => cids.toReversed() });
});

test("an Invocation for another executor or command is refused", async () => {
  await refuses("ucan_audience", links(), { aud: stranger.did() });
  await refuses("ucan_audience", links(), { aud: root.did() });
  await refuses("ucan_command", links(), {
    cmd: "/atproto/admin/read/search-accounts",
  });
  await refuses("ucan_command", links(), {}, {}, { command: "/atproto/admin" });
});

test("the Invocation repeats the input of the request", async () => {
  const { bearer } = await sign(links());
  await verify(bearer, { input: { include: ["a", "b"], did: "did:plc:one" } });
  for (const other of [
    { ...input, did: "did:plc:two" },
    { ...input, extra: true },
    { did: input.did },
    { ...input, include: ["b", "a"] },
    { ...input, include: "a" },
    { ...input, amount: 1.5 },
    { ...input, extra: undefined },
    JSON.parse('{"did":"did:plc:one","include":["a","b"],"__proto__":{}}'),
    undefined,
  ])
    await assert.rejects(verify(bearer, { input: other }), {
      reason: "ucan_input",
    });
});

test("an input that only encodes like the signed one is refused", async () => {
  for (const [signed, sent] of [
    ["\ufffd", "\ud800"],
    [0, -0],
  ]) {
    const { bearer } = await sign(links(), {
      args: { uri: HOST, input: { ...input, q: signed } },
    });
    await verify(bearer, { input: { ...input, q: signed } });
    await assert.rejects(verify(bearer, { input: { ...input, q: sent } }), {
      reason: "ucan_input",
    });
  }
});

test("a time that is no number refuses", async () => {
  for (const now of [undefined, Number.NaN, "soon"]) {
    await refuses("ucan_lifetime", links(), {}, {}, { now });
    await refuses("ucan_lifetime", links(), { exp: 0 }, {}, { now });
  }
});

test("the replay record outlives an Invocation on a node whose clock is behind", async () => {
  const { bearer } = await sign(links(), { exp: NOW + 360 });
  await verify(bearer);
  const later = NOW * 1000 + INVOCATION_REPLAY_MS;
  await verify(bearer, { now: later - 60_000 });
  await assert.rejects(verify(bearer, { now: later - 59_999 }), {
    reason: "ucan_expired",
  });
});

test("a refusal names the root only after every signature was verified", async () => {
  const rootOf = async (bearer, expected) => {
    try {
      await verify(bearer, expected);
    } catch (error) {
      return [error.reason, error.rootCid];
    }
  };
  const narrow = await sign(altered(2, { pol: [["==", ".input.did", "no"]] }));
  assert.deepEqual(await rootOf(narrow.bearer), [
    "ucan_policy",
    narrow.proofs[0].cid,
  ]);
  const good = await sign(links());
  assert.deepEqual(await rootOf(good.bearer, { command: "/other" }), [
    "ucan_command",
    good.proofs[0].cid,
  ]);
  const forged = Buffer.from(good.invocation.bytes);
  forged[10] ^= 1;
  assert.deepEqual(
    await rootOf(
      writeContainer([...good.proofs.map(({ bytes }) => bytes), forged]),
    ),
    ["ucan_signature", undefined],
  );
  const absent = await cidForLex("absent");
  const unknown = await sign(links(), {}, { prf: ([, b]) => [absent, b] });
  assert.deepEqual(await rootOf(unknown.bearer), ["ucan_proofs", undefined]);
});

test("a whole number that a double cannot tell from the next is refused", async () => {
  const { bearer } = await sign(links(), {
    args: { uri: HOST, input: { ...input, amount: 2n ** 53n } },
  });
  await assert.rejects(
    verify(bearer, { input: { ...input, amount: 2 ** 53 } }),
    { reason: "ucan_input" },
  );
});

test("the policies of a chain share one limit", async () => {
  const statements = (count) =>
    Array.from({ length: count }, () => ["==", ".uri", HOST]);
  const chain = (count) =>
    links().map((link) => ({ ...link, pol: statements(count) }));
  await accepts(chain(21));
  await refuses("ucan_policy_size", chain(22));
});

test("the policy of every link holds", async () => {
  const other = ["==", ".input.did", "did:plc:two"];
  for (const index of [0, 1, 2]) {
    await refuses("ucan_policy", altered(index, { pol: [other] }));
    await refuses(
      "ucan_policy_unsupported",
      altered(index, { pol: [[">", ".input.count", 1]] }),
    );
  }
  await refuses("ucan_policy", links(), {
    args: { uri: "entryway:pds:host-b", input },
  });
});

test("a chain to another root verifies nothing here", async () => {
  await refuses("ucan_subject", links(), {}, {}, { rootDid: stranger.did() });
});

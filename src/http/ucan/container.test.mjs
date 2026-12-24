import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Secp256k1Keypair } from "@atproto/crypto";
import { cidForLex, decode, encode } from "@atproto/lex-cbor";
import { verifyInvocation } from "../../../dist/src/http/ucan/chain.js";
import {
  MAX_CONTAINER_LENGTH,
  readContainer,
  writeContainer,
} from "../../../dist/src/http/ucan/container.js";
import { signToken } from "../../../dist/src/http/ucan/envelope.js";

const tokens = [Buffer.from("a"), Buffer.from("aa"), Buffer.from("b")];

const packed = (content, header = "C") => {
  const bytes = "OP".includes(header)
    ? gzipSync(content)
    : Buffer.from(content);
  return (
    header + bytes.toString("BO".includes(header) ? "base64" : "base64url")
  );
};
const listed = (entries) => encode({ "ctn-v1": entries });

const refuses = (container, reason) =>
  assert.throws(() => readContainer(container), { name: "UcanError", reason });

test("each accepted form gives the same tokens", () => {
  for (const header of ["B", "C", "O", "P"])
    assert.deepEqual(
      readContainer(packed(listed(tokens), header)).map((token) =>
        Buffer.from(token),
      ),
      tokens,
    );
  assert.equal(writeContainer(tokens.toReversed()), packed(listed(tokens)));
});

test("another form is refused", () => {
  const body = packed(listed(tokens)).slice(1);
  for (const header of ["@", "M", "A", "c", " ", ""])
    refuses(header + (header && body), "ucan_container_header");
});

test("only the exact base64 spelling is accepted", () => {
  const url = packed(listed(tokens));
  const padded = packed(listed([Buffer.from("aaa")]), "B");
  assert.match(padded, /=$/);
  readContainer(padded);
  for (const container of [
    `${url}=`,
    `${url} `,
    `${url.slice(0, 5)}\n${url.slice(5)}`,
    `${url}*`,
    padded.replace(/=+$/, ""),
    `B${url.slice(1)}=`,
    `P${url.slice(1)}`,
    `P${gzipSync(listed(tokens)).subarray(0, -4).toString("base64url")}`,
  ])
    refuses(container, "ucan_container_encoding");
});

test("a body that inflates past the limit is refused before it is allocated", () => {
  const bomb = packed(Buffer.alloc(8 * 1024 * 1024), "P");
  assert.ok(bomb.length < MAX_CONTAINER_LENGTH);
  const before = process.memoryUsage().arrayBuffers;
  refuses(bomb, "ucan_container_size");
  assert.ok(process.memoryUsage().arrayBuffers - before < 1024 * 1024);

  // Twelve bytes surround the one entry.
  const exact = 64 * 1024 - 12;
  assert.equal(
    readContainer(packed(listed([Buffer.alloc(exact)]), "P")).length,
    1,
  );
  refuses(
    packed(listed([Buffer.alloc(exact + 1)]), "P"),
    "ucan_container_size",
  );
});

test("a container that holds anything but tokens in order is refused", () => {
  const [a, aa, b] = tokens;
  for (const content of [
    { "ctn-v1": tokens, other: 1 },
    { "ctn-v2": tokens },
    { "ctn-v1": { a } },
    { "ctn-v1": [a, "text"] },
    {},
    tokens,
    1,
  ])
    refuses(packed(encode(content)), "ucan_container_shape");
  refuses(packed(listed([b, a])), "ucan_container_order");
  refuses(packed(listed([aa, a, b])), "ucan_container_order");
  refuses(packed(listed([a, a])), "ucan_container_order");
  const many = [1, 2, 3, 4, 5, 6, 7].map((value) => Buffer.from([value]));
  assert.equal(readContainer(packed(listed(many.slice(1)))).length, 6);
  refuses(packed(listed(many)), "ucan_container_count");
  refuses(
    packed(Buffer.concat([listed(tokens), Buffer.alloc(1)])),
    "ucan_noncanonical",
  );
});

test("one Invocation and only the Delegations that it names are accepted", async () => {
  const now = 1_800_000_000_000;
  const [root, delegate] = await Promise.all([
    Secp256k1Keypair.create(),
    Secp256k1Keypair.create(),
  ]);
  const delegation = async (nonce) =>
    signToken(
      {
        tag: "ucan/dlg@1.0.0",
        payload: {
          iss: root.did(),
          aud: delegate.did(),
          sub: root.did(),
          cmd: "/atproto/admin",
          pol: [],
          nonce: new Uint8Array(16).fill(nonce),
          exp: now / 1000 + 60,
        },
      },
      root,
    );
  const named = await delegation(1);
  const other = await delegation(2);
  const invocation = async (nonce) =>
    signToken(
      {
        tag: "ucan/inv@1.0.0",
        payload: {
          iss: delegate.did(),
          sub: root.did(),
          cmd: "/atproto/admin/read",
          args: { uri: "entryway:pds:host-a", input: {} },
          prf: [await cidForLex(decode(named.bytes))],
          nonce: new Uint8Array(12).fill(nonce),
          exp: now / 1000 + 60,
        },
      },
      delegate,
    );
  const first = await invocation(1);
  const second = await invocation(2);
  const verify = (...signed) =>
    verifyInvocation(writeContainer(signed.map(({ bytes }) => bytes)), {
      command: "/atproto/admin/read",
      input: {},
      now,
      rootDid: root.did(),
    });
  await verify(named, first);
  await assert.rejects(verify(named, first, second), {
    reason: "ucan_invocation_count",
  });
  await assert.rejects(verify(named), { reason: "ucan_invocation_count" });
  await assert.rejects(verify(named, other, first), {
    reason: "ucan_unreferenced",
  });
});

test("the longest container arrives at a stock Node server beside ordinary headers", async (t) => {
  const server = createServer((req, res) => {
    try {
      const container = req.headers.authorization.slice("Bearer ".length);
      res.end(`${container.length}:${readContainer(container).length}`);
    } catch (error) {
      res.end(error.reason);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const ordinary = {
    host: "entryway.example.com",
    "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
    accept: "application/json, text/plain, */*",
    "accept-language": "en-GB,en;q=0.9",
    "accept-encoding": "gzip, deflate, br, zstd",
    "content-type": "application/json",
    "x-forwarded-for": "2001:db8::1, 2001:db8::2",
    "x-forwarded-proto": "https",
    "x-forwarded-host": "entryway.example.com",
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    cookie: `session=${"s".repeat(3000)}`,
  };
  const send = async (container) => {
    const call = request({
      port: server.address().port,
      path: "/xrpc/com.atproto.admin.getAccountInfo?did=did:plc:one",
      headers: { ...ordinary, authorization: `Bearer ${container}` },
      agent: false,
    });
    call.end();
    const [response] = await once(call, "response");
    let body = "";
    for await (const chunk of response.setEncoding("utf8")) body += chunk;
    return { status: response.statusCode, body };
  };
  const ofLength = (length) => {
    // Twelve bytes surround the one entry.
    const size = Math.floor(((length - 1) * 3) / 4) - 12;
    const container = packed(listed([Buffer.alloc(size)]));
    assert.equal(container.length, length);
    return container;
  };

  assert.deepEqual(await send(ofLength(MAX_CONTAINER_LENGTH)), {
    status: 200,
    body: `${MAX_CONTAINER_LENGTH}:1`,
  });
  assert.deepEqual(await send(ofLength(MAX_CONTAINER_LENGTH + 1)), {
    status: 200,
    body: "ucan_container_size",
  });
  // What the plain server would do with a longer one.
  assert.equal((await send(ofLength(16 * 1024))).status, 431);
});

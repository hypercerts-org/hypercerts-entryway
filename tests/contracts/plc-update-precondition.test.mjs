import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { CustodyPlcClient } from "../../dist/src/plc/observations.js";

async function directory(t, handler) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return new CustodyPlcClient(`http://127.0.0.1:${server.address().port}`);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function createFixtures() {
  const signer = await Secp256k1Keypair.create();
  const signingKey = (await Secp256k1Keypair.create()).did();
  const rotationKeys = [signer.did()];
  const handle = "alice.example.com";
  const pds = "https://pds.example.com";
  const { did, op: genesis } = await plc.createOp({
    signingKey,
    rotationKeys,
    handle,
    pds,
    signer,
  });
  const update = await plc.updateHandleOp(
    genesis,
    signer,
    "at://new.example.com",
  );
  const tombstone = await plc.tombstoneOp(await cidForCbor(genesis), signer);
  return {
    signer,
    signingKey,
    rotationKeys,
    handle,
    pds,
    did,
    genesis,
    update,
    tombstone,
  };
}

async function recordingDirectory(t) {
  const requests = [];
  const client = await directory(t, async (req, res) => {
    const body = await readBody(req);
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });
    res.writeHead(200);
    res.end();
  });
  return { client, requests };
}

test("update carries If-Match with quoted predecessor CID and exact JSON body", async (t) => {
  const { did, genesis, update } = await createFixtures();
  const { client, requests } = await recordingDirectory(t);
  const expectedPrev = String(await cidForCbor(genesis));
  await client.sendOperation(did, update);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, `/${encodeURIComponent(did)}`);
  assert.equal(update.prev, expectedPrev);
  assert.equal(requests[0].headers["if-match"], `"${update.prev}"`);
  assert.ok(
    requests[0].headers["content-type"]?.startsWith("application/json"),
  );
  assert.deepEqual(JSON.parse(requests[0].body), update);
});

test("tombstone carries If-Match with quoted predecessor CID and exact JSON body", async (t) => {
  const { did, tombstone } = await createFixtures();
  const { client, requests } = await recordingDirectory(t);
  await client.sendOperation(did, tombstone);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, `/${encodeURIComponent(did)}`);
  assert.equal(requests[0].headers["if-match"], `"${tombstone.prev}"`);
  assert.deepEqual(JSON.parse(requests[0].body), tombstone);
});

test("genesis creation never carries If-Match", async (t) => {
  const { did, genesis } = await createFixtures();
  const { client, requests } = await recordingDirectory(t);
  await client.sendOperation(did, genesis);
  assert.equal(requests.length, 1);
  assert.equal("if-match" in requests[0].headers, false);
  assert.deepEqual(JSON.parse(requests[0].body), genesis);
});

test("inherited plc.Client helpers obey the If-Match rule", async (t) => {
  const { signer, signingKey, rotationKeys, handle, pds, did, genesis } =
    await createFixtures();
  const posts = [];
  const client = await directory(t, async (req, res) => {
    const body = await readBody(req);
    if (
      req.method === "GET" &&
      req.url === `/${encodeURIComponent(did)}/log/last`
    ) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(genesis));
      return;
    }
    if (req.method === "POST") {
      posts.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await client.createDid({ signingKey, handle, pds, rotationKeys, signer });
  await client.updateHandle(did, signer, "new.example.com");

  assert.equal(posts.length, 2);
  assert.equal("if-match" in posts[0].headers, false);
  assert.equal(
    posts[1].headers["if-match"],
    `"${String(await cidForCbor(genesis))}"`,
  );
  assert.equal(posts[1].url, `/${encodeURIComponent(did)}`);
});

test("unprovable or malformed prev omits If-Match", async (t) => {
  const { did, update } = await createFixtures();
  const { client, requests } = await recordingDirectory(t);
  const withoutPrev = { ...update };
  delete withoutPrev.prev;

  await client.sendOperation(did, { ...update, prev: "" });
  await client.sendOperation(did, withoutPrev);
  await client.sendOperation(did, { ...update, prev: 123 });
  await client.sendOperation(did, { ...update, prev: { cid: "bafy" } });

  assert.equal(requests.length, 4);
  for (const request of requests)
    assert.equal("if-match" in request.headers, false);
});

test("412 is one PlcClientError with no retry", async (t) => {
  const { did, update } = await createFixtures();
  let count = 0;
  let payload;
  const client = await directory(t, async (req, res) => {
    await readBody(req);
    count++;
    res.writeHead(412, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });

  for (payload of [
    { message: "DID not registered" },
    { message: "If-Match does not match the most recent operation" },
  ]) {
    count = 0;
    await assert.rejects(client.sendOperation(did, update), (error) => {
      assert.ok(error instanceof plc.PlcClientError);
      assert.equal(error.status, 412);
      assert.deepEqual(error.data, payload);
      return true;
    });
    assert.equal(count, 1);
  }
});

test("HTTP error parity matches pinned @did-plc/lib 0.0.4", async (t) => {
  const { did, update } = await createFixtures();
  let status;
  let body;
  const client = await directory(t, async (req, res) => {
    await readBody(req);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
  const upstream = new plc.Client(client.url);

  for (status of [400, 404, 408, 409, 412, 429, 500, 503]) {
    for (body of [
      JSON.stringify({ message: "DirectoryFailure" }),
      "not json",
      "",
    ]) {
      let expected;
      try {
        await upstream.sendOperation(did, update);
        assert.fail("Expected upstream error");
      } catch (error) {
        expected = error;
      }
      await assert.rejects(client.sendOperation(did, update), (error) => {
        assert.ok(error instanceof plc.PlcClientError);
        assert.equal(error.status, expected.status);
        assert.deepEqual(error.data, expected.data);
        assert.equal(error.message, expected.message);
        return true;
      });
    }
  }
});

test("connection loss retains the no-response 500 mapping", async (t) => {
  const { did, update } = await createFixtures();
  const client = await directory(t, (req) => {
    req.socket.destroy();
  });

  await assert.rejects(client.sendOperation(did, update), (error) => {
    assert.ok(error instanceof plc.PlcClientError);
    assert.equal(error.status, 500);
    assert.equal(error.data, undefined);
    return true;
  });
});

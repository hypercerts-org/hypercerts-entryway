import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import { CustodyPlcClient } from "../../dist/src/plc/observations.js";
import { Secp256k1MigrationPlcSigner } from "../../dist/src/plc/signing.js";
import {
  loadRotationSigner,
  planPlcKeyRotation,
  rotateDidPlcKey,
} from "../../scripts/rotate-plc-keys.mjs";

const execFileAsync = promisify(execFile);

async function makeKey() {
  const kp = await Secp256k1Keypair.create({ exportable: true });
  const hex = Buffer.from(await kp.export()).toString("hex");
  const signer = await Secp256k1MigrationPlcSigner.fromHex(hex);
  return { did: kp.did(), hex, signer, kp };
}

async function startMockPlc(t) {
  const logs = new Map();
  let failNextPostOnce = false;
  const receivedIfMatch = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const auditMatch = url.pathname.match(/^\/([^/]+)\/log\/audit$/);
    if (req.method === "GET" && auditMatch) {
      const did = decodeURIComponent(auditMatch[1]);
      const entries = logs.get(did);
      if (!entries) {
        res.writeHead(404).end(JSON.stringify({ message: "NotFound" }));
        return;
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(entries));
      return;
    }
    const postMatch = url.pathname.match(/^\/([^/]+)$/);
    if (req.method === "POST" && postMatch) {
      const did = decodeURIComponent(postMatch[1]);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const op = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const entries = logs.get(did) ?? [];
      const currentHead = entries.at(-1);
      receivedIfMatch.push(req.headers["if-match"] ?? null);
      if (currentHead && req.headers["if-match"] !== `"${currentHead.cid}"`) {
        res
          .writeHead(412)
          .end(JSON.stringify({ message: "PreconditionFailed" }));
        return;
      }
      const cid = String(await cidForCbor(op));
      entries.push({
        did,
        operation: op,
        cid,
        nullified: false,
        createdAt: new Date().toISOString(),
      });
      logs.set(did, entries);
      if (failNextPostOnce) {
        failNextPostOnce = false;
        res
          .writeHead(502)
          .end(JSON.stringify({ message: "SimulatedLostReply" }));
        return;
      }
      res.writeHead(200).end(JSON.stringify({ cid }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    receivedIfMatch,
    setFailNextPostOnce() {
      failNextPostOnce = true;
    },
    async seedGenesis(did, operation) {
      const cid = String(await cidForCbor(operation));
      logs.set(did, [
        {
          did,
          operation,
          cid,
          nullified: false,
          createdAt: new Date().toISOString(),
        },
      ]);
      return cid;
    },
  };
}

test("planPlcKeyRotation preserves [user, offline, hot] priority and fails closed on invalid states", async () => {
  const [user, offline, hot, newHot, newOffline, repo] = await Promise.all([
    makeKey(),
    makeKey(),
    makeKey(),
    makeKey(),
    makeKey(),
    makeKey(),
  ]);
  const { op: genesis } = await hot.signer.signGenesis({
    handle: "alice.entryway.example",
    pds: "https://pds1.example",
    signingKey: repo.did,
    rotationKeys: [user.did, offline.did, hot.did],
  });

  // Hot rotation preserves user at index 0 and offline at index 1.
  const hotPlan = planPlcKeyRotation({
    head: genesis,
    oldKey: hot.did,
    newKey: newHot.did,
    role: "hot",
  });
  assert.equal(hotPlan.status, "rotate");
  assert.deepEqual(hotPlan.nextRotationKeys, [
    user.did,
    offline.did,
    newHot.did,
  ]);

  // Offline rotation preserves user at index 0 and hot at index 2.
  const offlinePlan = planPlcKeyRotation({
    head: genesis,
    oldKey: offline.did,
    newKey: newOffline.did,
    role: "offline",
  });
  assert.equal(offlinePlan.status, "rotate");
  assert.deepEqual(offlinePlan.nextRotationKeys, [
    user.did,
    newOffline.did,
    hot.did,
  ]);

  // Idempotent when already rotated.
  const already = planPlcKeyRotation({
    head: { ...genesis, rotationKeys: [user.did, offline.did, newHot.did] },
    oldKey: hot.did,
    newKey: newHot.did,
    role: "hot",
  });
  assert.equal(already.status, "already-current");

  // Enforces role slot priority: --role hot refuses offline/user slots;
  // --role offline refuses user slot (index 0 in 3-key set) and hot slot;
  // already-current refuses newKey sitting in the wrong role slot.
  assert.throws(
    () =>
      planPlcKeyRotation({
        head: genesis,
        oldKey: user.did,
        newKey: newHot.did,
        role: "hot",
      }),
    /RotationRolePriorityConflict/,
  );
  assert.throws(
    () =>
      planPlcKeyRotation({
        head: genesis,
        oldKey: offline.did,
        newKey: newHot.did,
        role: "hot",
      }),
    /RotationRolePriorityConflict/,
  );
  assert.throws(
    () =>
      planPlcKeyRotation({
        head: genesis,
        oldKey: user.did,
        newKey: newOffline.did,
        role: "offline",
      }),
    /RotationRolePriorityConflict/,
  );
  assert.throws(
    () =>
      planPlcKeyRotation({
        head: genesis,
        oldKey: hot.did,
        newKey: newOffline.did,
        role: "offline",
      }),
    /RotationRolePriorityConflict/,
  );
  assert.throws(
    () =>
      planPlcKeyRotation({
        head: genesis,
        oldKey: newHot.did,
        newKey: user.did,
        role: "hot",
      }),
    /RotationRolePriorityConflict/,
  );

  // Fails closed on missing oldKey, duplicate newKey, unchanged key, tombstone.
  assert.throws(
    () =>
      planPlcKeyRotation({
        head: genesis,
        oldKey: newOffline.did,
        newKey: newHot.did,
        role: "hot",
      }),
    /RotationKeyNotFound/,
  );
  assert.throws(
    () =>
      planPlcKeyRotation({
        head: genesis,
        oldKey: hot.did,
        newKey: offline.did,
        role: "hot",
      }),
    /DuplicateRotationKey/,
  );
  assert.throws(
    () =>
      planPlcKeyRotation({
        head: genesis,
        oldKey: hot.did,
        newKey: hot.did,
        role: "hot",
      }),
    /UnchangedRotationKey/,
  );
  assert.throws(
    () =>
      planPlcKeyRotation({
        head: { type: "plc_tombstone", prev: "bafy", sig: "sig" },
        oldKey: hot.did,
        newKey: newHot.did,
        role: "hot",
      }),
    /InvalidPlcOperation/,
  );
});

test("rotateDidPlcKey exercises planned hot rotation, offline-signed compromise recovery, offline rotation, If-Match, and lost-reply recovery", async (t) => {
  const plc = await startMockPlc(t);
  const [user, offline, hot, hot2, hot3, offline2, repo, outsider] =
    await Promise.all([
      makeKey(),
      makeKey(),
      makeKey(),
      makeKey(),
      makeKey(),
      makeKey(),
      makeKey(),
      makeKey(),
    ]);
  const { did, op: genesis } = await hot.signer.signGenesis({
    handle: "bob.entryway.example",
    pds: "https://pds1.example",
    signingKey: repo.did,
    rotationKeys: [user.did, offline.did, hot.did],
  });
  const genesisCid = await plc.seedGenesis(did, genesis);

  // Unauthorized signer fails closed before submitting anything.
  await assert.rejects(
    () =>
      rotateDidPlcKey({
        plcUrl: plc.url,
        did,
        signer: outsider.signer,
        oldKey: hot.did,
        newKey: hot2.did,
        role: "hot",
      }),
    /AuthorityNotDelegated/,
  );
  assert.equal(plc.receivedIfMatch.length, 0);

  // 1. Planned hot key rotation signed by old hot key, with lost HTTP reply recovery!
  plc.setFailNextPostOnce();
  const r1 = await rotateDidPlcKey({
    plcUrl: plc.url,
    did,
    signer: hot.signer,
    oldKey: hot.did,
    newKey: hot2.did,
    role: "hot",
  });
  assert.equal(r1.status, "rotated");
  assert.equal(r1.previousCid, genesisCid);
  assert.deepEqual(r1.rotationKeys, [user.did, offline.did, hot2.did]);
  assert.equal(plc.receivedIfMatch.at(-1), `"${genesisCid}"`);

  // Repeat is idempotent (no second POST).
  const r1Repeat = await rotateDidPlcKey({
    plcUrl: plc.url,
    did,
    signer: hot.signer,
    oldKey: hot.did,
    newKey: hot2.did,
    role: "hot",
  });
  assert.equal(r1Repeat.status, "already-current");
  assert.equal(plc.receivedIfMatch.length, 1);

  // 2. Hot-key compromise recovery signed by operator offline recovery key!
  const r2 = await rotateDidPlcKey({
    plcUrl: plc.url,
    did,
    signer: offline.signer,
    oldKey: hot2.did,
    newKey: hot3.did,
    role: "hot",
  });
  assert.equal(r2.status, "rotated");
  assert.deepEqual(r2.rotationKeys, [user.did, offline.did, hot3.did]);
  assert.equal(plc.receivedIfMatch.at(-1), `"${r1.newCid}"`);

  // 3. Operator offline key rotation signed by old offline key, via CLI + 0600 file!
  const dir = mkdtempSync(join(tmpdir(), "entryway-plc-rotate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const badPermsFile = join(dir, "insecure.key");
  writeFileSync(badPermsFile, `${offline.hex}\n`, { mode: 0o644 });
  chmodSync(badPermsFile, 0o644);
  await assert.rejects(
    () => loadRotationSigner({ keyFile: badPermsFile }),
    /InsecureSigningKeyFilePermissions/,
  );

  const keyFile = join(dir, "offline.key");
  writeFileSync(keyFile, `${offline.hex}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [
      "scripts/rotate-plc-keys.mjs",
      "--plc-url",
      plc.url,
      "--role",
      "offline",
      "--old-key",
      offline.did,
      "--new-key",
      offline2.did,
      "--did",
      did,
    ],
    {
      env: { ...process.env, PLC_SIGNING_KEY_FILE: keyFile },
    },
  );
  assert.equal(stderr, "");
  assert.equal(stdout.includes(offline.hex), false);
  assert.equal(stdout.includes(hot3.hex), false);
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].status, "rotated");
  assert.deepEqual(report.results[0].rotationKeys, [
    user.did,
    offline2.did,
    hot3.did,
  ]);
  assert.match(
    report.historicalKeyReminder,
    /HISTORICAL_PLC_RECOVERY_KEY_DIDS/,
  );

  // Passing an accidental private key positionally never echoes it to stderr.
  let argError;
  try {
    await execFileAsync(process.execPath, [
      "scripts/rotate-plc-keys.mjs",
      offline.hex,
    ]);
  } catch (error) {
    argError = error;
  }
  assert.ok(argError);
  assert.equal(argError.stderr.includes(offline.hex), false);
  assert.deepEqual(JSON.parse(argError.stderr), {
    ok: false,
    error: "UnexpectedArgument",
  });
});

test("rotateDidPlcKey fails closed with PlcConcurrentModification if another writer lands the replacement key alongside other changes", async (t) => {
  const plc = await startMockPlc(t);
  const [user, offline, hot, hot2, repo] = await Promise.all([
    makeKey(),
    makeKey(),
    makeKey(),
    makeKey(),
    makeKey(),
  ]);
  const { did, op: genesis } = await hot.signer.signGenesis({
    handle: "carol.entryway.example",
    pds: "https://pds1.example",
    signingKey: repo.did,
    rotationKeys: [user.did, offline.did, hot.did],
  });
  // Simulate another authorized writer concurrently installing hot2 while also
  // changing the handle so the directory head has a different CID than ours.
  const genesisCid = await plc.seedGenesis(did, genesis);
  const concurrentOp = await user.signer.signPublicUpdate(
    genesis,
    {
      rotationKeys: [user.did, offline.did, hot2.did],
      alsoKnownAs: ["at://concurrent-change.example"],
    },
    async () => {},
  );
  class ConcurrentPlcClient extends CustodyPlcClient {
    async sendOperation() {
      // Instead of accepting our op, publish the concurrent writer's divergent op and fail our POST.
      const res = await fetch(`${plc.url}/${encodeURIComponent(did)}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "if-match": `"${genesisCid}"`,
        },
        body: JSON.stringify(concurrentOp),
      });
      assert.equal(res.ok, true);
      throw new Error("PlcSubmissionFailed");
    }
  }
  const concurrentClient = new ConcurrentPlcClient(plc.url);

  await assert.rejects(
    () =>
      rotateDidPlcKey({
        plcUrl: plc.url,
        did,
        signer: hot.signer,
        oldKey: hot.did,
        newKey: hot2.did,
        role: "hot",
        client: concurrentClient,
      }),
    /PlcConcurrentModification/,
  );
});

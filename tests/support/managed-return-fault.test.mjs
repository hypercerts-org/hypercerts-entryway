import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cidForCbor } from "@atproto/common";
import {
  createLazyManagedReturnFault,
  createManagedReturnFault,
} from "./managed-return-fault.mjs";

const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const origin = "https://plc.example";
const endpoint = "https://pds.example";
const signingKey = "did:key:zfixture";
const operation = {
  type: "plc_operation",
  prev: "fixture-predecessor",
  verificationMethods: { atproto: signingKey },
  services: { atproto_pds: { endpoint } },
  sig: "fixture-signature",
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
function armCounter(directory) {
  const binding = createHash("sha256")
    .update(JSON.stringify([origin, did, operation.prev, signingKey, endpoint]))
    .digest("hex");
  writeFileSync(
    join(directory, "plc-return-sends.json"),
    JSON.stringify({ binding, sendCount: 0 }),
    { mode: 0o600, flag: "wx" },
  );
}
function setup(t, delegate, holdMs = 1000) {
  const directory = mkdtempSync(join(tmpdir(), "managed-return-fault-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = {
    delegate,
    directory,
    origin,
    did,
    predecessor: operation.prev,
    signingKey,
    endpoint,
    holdMs,
  };
  armCounter(directory);
  const fault = createManagedReturnFault(config);
  t.after(() => fault.close());
  const marker = () =>
    JSON.parse(readFileSync(join(directory, "plc-return-fault.json"), "utf8"));
  return { fault, config, directory, marker };
}

test("delegates exact arguments and holds only after successful upstream completion", async (t) => {
  let complete;
  const receiver = { url: origin };
  const calls = [];
  const { fault, directory, marker } = setup(t, function (...args) {
    calls.push({ receiver: this, args });
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  const invocation = fault.wrapper.call(receiver, did, operation);
  const result = invocation.catch((error) => error);
  await tick();
  assert.deepEqual(readdirSync(directory), ["plc-return-sends.json"]);
  assert.equal(
    JSON.parse(readFileSync(join(directory, "plc-return-sends.json")))
      .sendCount,
    1,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].receiver, receiver);
  assert.equal(calls[0].args[0], did);
  assert.equal(calls[0].args[1], operation);
  complete("upstream-result");
  await tick();
  assert.deepEqual(Object.keys(marker()).sort(), [
    "binding",
    "lastOperationCid",
    "operationCid",
    "responseDrained",
    "sendCount",
  ]);
  assert.equal(marker().responseDrained, true);
  assert.equal(marker().sendCount, 1);
  assert.equal(marker().operationCid, String(await cidForCbor(operation)));
  let settled = false;
  result.then(() => {
    settled = true;
  });
  await tick();
  assert.equal(settled, false);
  fault.close();
  assert.match((await result).message, /ManagedReturnFaultCancelled/);
});

test("nonmatches pass through unchanged and failed sends never create a marker", async (t) => {
  const failure = new Error("upstream failure");
  const calls = [];
  const { fault, directory } = setup(t, async function (...args) {
    calls.push([this, ...args]);
    if (args[0] === did && this.url === origin && args[1] === operation)
      throw failure;
    return "passed";
  });
  const cases = [
    [{ url: "https://other.example" }, did, operation],
    [{ url: origin }, "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", operation],
    [{ url: origin }, did, { ...operation, prev: "other" }],
    [
      { url: origin },
      did,
      { ...operation, verificationMethods: { atproto: "did:key:other" } },
    ],
    [
      { url: origin },
      did,
      {
        ...operation,
        services: { atproto_pds: { endpoint: "https://other.example" } },
      },
    ],
    [{ url: origin }, did, { ...operation, sig: "" }],
  ];
  for (const [receiver, inputDid, op] of cases)
    assert.equal(await fault.wrapper.call(receiver, inputDid, op), "passed");
  await assert.rejects(
    fault.wrapper.call({ url: origin }, did, operation),
    (error) => error === failure,
  );
  assert.equal(calls.length, cases.length + 1);
  assert.deepEqual(readdirSync(directory), ["plc-return-sends.json"]);
  assert.equal(
    JSON.parse(readFileSync(join(directory, "plc-return-sends.json")))
      .sendCount,
    5,
  );
});

test("restart retains first CID, counts subsequent matching sends and never re-holds", async (t) => {
  const { fault, config, marker } = setup(t, async () => "sent");
  const first = fault.wrapper
    .call({ url: origin }, did, operation)
    .catch((error) => error);
  await tick();
  assert.equal(marker().sendCount, 1);
  fault.close();
  assert.match((await first).message, /ManagedReturnFaultCancelled/);
  const restarted = createManagedReturnFault(config);
  t.after(() => restarted.close());
  const later = { ...operation, sig: "another-fixture-signature" };
  assert.equal(
    await restarted.wrapper.call({ url: origin }, did, later),
    "sent",
  );
  assert.equal(marker().sendCount, 2);
  assert.equal(marker().operationCid, String(await cidForCbor(operation)));
  assert.equal(marker().lastOperationCid, String(await cidForCbor(later)));
  restarted.close();
  const failed = createManagedReturnFault({
    ...config,
    delegate: async () => {
      throw new Error("failed after restart");
    },
  });
  t.after(() => failed.close());
  await assert.rejects(failed.wrapper.call({ url: origin }, did, operation), {
    message: "failed after restart",
  });
  assert.equal(marker().sendCount, 3);
  await assert.rejects(
    failed.wrapper.call({ url: origin }, did, {
      ...operation,
      prev: "changed",
    }),
    { message: "failed after restart" },
  );
  assert.equal(marker().sendCount, 3);
  assert.equal(
    JSON.parse(readFileSync(join(config.directory, "plc-return-sends.json")))
      .sendCount,
    4,
  );
  failed.close();
  rmSync(join(config.directory, "plc-return-sends.json"));
  assert.throws(() => createManagedReturnFault(config), { code: "ENOENT" });
});

test("hold has a bounded timeout and cleanup prevents later holds", async (t) => {
  const { fault, marker } = setup(t, async () => "sent", 20);
  await assert.rejects(fault.wrapper.call({ url: origin }, did, operation), {
    message: "ManagedReturnFaultTimedOut",
  });
  assert.equal(marker().sendCount, 1);
  fault.close();
  assert.equal(
    await fault.wrapper.call({ url: origin }, did, operation),
    "sent",
  );
  assert.equal(marker().sendCount, 1);
});

test("lazy arm passes through only absent configuration and then holds exact success", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "managed-return-lazy-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configPath = join(directory, "config.json");
  let calls = 0;
  const fault = createLazyManagedReturnFault({
    configPath,
    delegate: async () => {
      calls += 1;
      return "sent";
    },
  });
  t.after(() => fault.close());
  assert.equal(
    await fault.wrapper.call({ url: origin }, did, operation),
    "sent",
  );
  writeFileSync(configPath, "not-json");
  await assert.rejects(
    fault.wrapper.call({ url: origin }, did, operation),
    SyntaxError,
  );
  assert.equal(calls, 1);
  writeFileSync(
    configPath,
    JSON.stringify({
      directory,
      origin,
      did,
      predecessor: operation.prev,
      signingKey,
      endpoint,
      holdMs: 1000,
    }),
  );
  armCounter(directory);
  const pending = fault.wrapper
    .call({ url: origin }, did, operation)
    .catch((error) => error);
  await tick();
  const marker = JSON.parse(
    readFileSync(join(directory, "plc-return-fault.json"), "utf8"),
  );
  assert.equal(marker.sendCount, 1);
  assert.equal(marker.responseDrained, true);
  fault.close();
  assert.match((await pending).message, /ManagedReturnFaultCancelled/);
  assert.equal(calls, 2);
});

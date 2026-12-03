// Test-only, read-only database and PLC evidence for the owned restart controller.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  linkSync,
  lstatSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cidForCbor } from "@atproto/common";
import { CustodyPlcClient } from "../../dist/src/plc/observations.js";
import { readManagedReturnProjection } from "./managed-return-projection.mjs";
import {
  validateManagedReturnCut,
  validateManagedReturnRestart,
  publishManagedReturnFinal,
} from "./managed-return-controller-evidence.mjs";

const [phase, directory, run] = process.argv.slice(2);
assert.ok(["arm", "cut", "restart", "final"].includes(phase));
assert.ok(isAbsolute(directory));
assert.match(run ?? "", /^[a-z0-9-]+$/);
const stat = lstatSync(directory);
assert.ok(
  stat.isDirectory() &&
    stat.uid === process.getuid() &&
    (stat.mode & 0o077) === 0,
);
const read = (name) =>
  JSON.parse(readFileSync(join(directory, `${name}.json`), "utf8"));
const write = (name, value) => {
  const temporary = join(directory, `.controller-${randomUUID()}`);
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  try {
    linkSync(temporary, join(directory, `${name}.json`));
  } finally {
    unlinkSync(temporary);
  }
};
const ready = read("ready");
assert.deepEqual(
  Object.keys(ready).sort(
    (left, right) => Number(left > right) - Number(left < right),
  ),
  ["did", "endpoint", "predecessor", "signingKey"],
);
assert.match(ready.did, /^did:plc:[a-z2-7]{24}$/);
const config = JSON.parse(
  readFileSync(
    process.env.SERVICE_CONFIG_PATH ?? "/config/config.json",
    "utf8",
  ),
);
const origin = new URL(config.plcUrl).origin;
assert.equal(config.plcUrl, origin);
const client = new CustodyPlcClient(config.plcUrl);
const canonical = async () => {
  const operation = await client.getLastOp(ready.did);
  assert.equal(operation.type, "plc_operation");
  assert.equal(operation.prev, ready.predecessor);
  assert.equal(operation.verificationMethods.atproto, ready.signingKey);
  assert.equal(operation.services.atproto_pds.endpoint, ready.endpoint);
  return String(await cidForCbor(operation));
};
const db = () =>
  new DatabaseSync("/data/account-authority.sqlite", { readOnly: true });
const projection = () => {
  const database = db();
  try {
    return readManagedReturnProjection(database, ready.did);
  } finally {
    database.close();
  }
};
if (phase === "arm") {
  assert.equal(new URL(ready.endpoint).origin, ready.endpoint);
  assert.ok(
    typeof ready.predecessor === "string" && ready.predecessor.length > 0,
  );
  assert.ok(
    typeof ready.signingKey === "string" &&
      ready.signingKey.startsWith("did:key:"),
  );
  const binding = createHash("sha256")
    .update(
      JSON.stringify([
        origin,
        ready.did,
        ready.predecessor,
        ready.signingKey,
        ready.endpoint,
      ]),
    )
    .digest("hex");
  write("plc-return-sends", { binding, sendCount: 0 });
  write("fault-config", { directory, origin, ...ready, holdMs: 300000 });
  write("armed", {
    did: ready.did,
    predecessor: ready.predecessor,
    armed: true,
  });
} else if (phase === "cut") {
  const fault = read("plc-return-fault");
  const sends = read("plc-return-sends");
  assert.equal(sends.binding, fault.binding);
  assert.equal(sends.sendCount, 1);
  const before = projection();
  const canonicalCid = await canonical();
  validateManagedReturnCut({
    ready,
    origin,
    fault,
    projection: before,
    canonicalCid,
  });
  write("cut", {
    did: ready.did,
    before,
    canonicalCid,
    operationCid: fault.operationCid,
    sendCount: fault.sendCount,
  });
} else if (phase === "restart") {
  const cut = read("cut");
  const fault = read("plc-return-fault");
  const sends = read("plc-return-sends");
  assert.equal(sends.binding, fault.binding);
  assert.equal(sends.sendCount, 1);
  const after = projection();
  const canonicalCid = await canonical();
  validateManagedReturnCut({
    ready,
    origin,
    fault,
    projection: after,
    canonicalCid,
  });
  validateManagedReturnRestart(cut.before, after);
  assert.equal(cut.operationCid, canonicalCid);
  write("restarted", {
    did: ready.did,
    predecessor: ready.predecessor,
    responseDrained: true,
    dispatcherStopped: true,
    sameNode: true,
    sendCount: fault.sendCount,
    fixtureSendCount: sends.sendCount,
    canonicalCid,
    operationCid: fault.operationCid,
    before: cut.before,
    after,
    dispatcherIsolationReference: `managed-return:${run}:worker-stopped`,
    upstreamDrainReference: `managed-return:${run}:upstream-drained`,
  });
} else {
  const completed = read("completed");
  const cut = read("cut");
  const fault = read("plc-return-fault");
  const sends = read("plc-return-sends");
  assert.equal(sends.binding, fault.binding);
  assert.equal(sends.sendCount, 1);
  const canonicalCid = await canonical();
  const current = projection();
  assert.equal(completed.did, ready.did);
  assert.equal(completed.operationId, cut.before.operation.id);
  assert.equal(completed.operationCid, canonicalCid);
  assert.equal(canonicalCid, cut.operationCid);
  assert.equal(fault.sendCount, 1);
  assert.equal(fault.operationCid, canonicalCid);
  assert.equal(fault.lastOperationCid, canonicalCid);
  assert.equal(current.operation.id, completed.operationId);
  assert.equal(current.operation.phase, "complete");
  assert.equal(current.attemptCount, 1);
  assert.equal(current.attempts[0].id, cut.before.attempts[0].id);
  assert.equal(current.transfer, null);
  assert.equal(current.account.pds_id, current.operation.targetPdsId);
  assert.equal(current.account.status, "active");
  const database = db();
  let historyIds;
  let custodyCid;
  try {
    // These raw rows store dates through the database boundary as {$date}
    // wrappers, so Date.parse yields NaN for every completedAt and the former
    // timestamp sort ordered the chain arbitrarily. Rebuild the A->B->C->A
    // chain from its endpoints instead.
    const completeHistories = database
      .prepare("SELECT value FROM key_value_state WHERE namespace = ?")
      .all("migration:history")
      .map(({ value }) => JSON.parse(value))
      .filter((item) => item.did === ready.did && item.phase === "complete");
    assert.equal(completeHistories.length, 3);
    const returned = completeHistories.filter(
      (item) => item.id === completed.operationId,
    );
    assert.equal(returned.length, 1);
    const departures = completeHistories.filter(
      (item) => item.id !== completed.operationId,
    );
    const first = departures.filter(
      (item) => item.sourcePdsId === current.operation.targetPdsId,
    );
    assert.equal(first.length, 1);
    const second = departures.filter(
      (item) => item.sourcePdsId === first[0].targetPdsId,
    );
    assert.equal(second.length, 1);
    const histories = [first[0], second[0], returned[0]];
    assert.equal(histories[2].sourcePdsId, histories[1].targetPdsId);
    assert.equal(histories[2].targetPdsId, histories[0].sourcePdsId);
    assert.equal(histories[2].id, completed.operationId);
    assert.equal(histories[2].returnIntent.priorOperationId, histories[0].id);
    historyIds = histories.map((item) => item.id);
    assert.equal(new Set(historyIds).size, 3);
    const inventory = database
      .prepare("SELECT value FROM migration_custody_inventory WHERE did = ?")
      .get(ready.did);
    assert.ok(inventory);
    custodyCid = JSON.parse(inventory.value).observation.headCid;
    assert.equal(custodyCid, canonicalCid);
  } finally {
    database.close();
  }
  publishManagedReturnFinal({
    did: ready.did,
    readCut: () => read("cut"),
    readFault: () => read("plc-return-fault"),
    readSends: () => read("plc-return-sends"),
    canonicalCid,
    publish: (counts) =>
      write("final", {
        did: ready.did,
        ...counts,
        canonicalCid,
        custodyCid,
        projection: current,
        historyIds,
      }),
  });
}

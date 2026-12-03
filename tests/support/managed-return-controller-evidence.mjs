// Test-only checks for operators running the isolated managed-return restart profile.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export function validateManagedReturnCut({
  ready,
  origin,
  fault,
  projection,
  canonicalCid,
}) {
  assert.match(ready.did, /^did:plc:[a-z2-7]{24}$/);
  assert.equal(new URL(origin).origin, origin);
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
  assert.equal(fault.binding, binding);
  assert.equal(fault.responseDrained, true);
  assert.equal(fault.sendCount, 1);
  assert.equal(fault.operationCid, fault.lastOperationCid);
  assert.ok(typeof canonicalCid === "string" && canonicalCid.length > 0);
  assert.equal(canonicalCid, fault.operationCid);
  assert.equal(projection.operation.did, ready.did);
  assert.equal(projection.operation.predecessor, ready.predecessor);
  assert.equal(projection.operation.plcOpCid, canonicalCid);
  assert.equal(
    projection.authority.id,
    projection.operation.authorityOperationId,
  );
  assert.equal(projection.transfer.did, ready.did);
  assert.equal(projection.transfer.operation_id, projection.operation.id);
  assert.equal(projection.transfer.transfer_kind, "managed");
  assert.equal(projection.placement.operation_id, projection.authority.id);
  assert.equal(projection.attemptCount, 1);
  assert.equal(projection.attempts.length, 1);
  const [attempt] = projection.attempts;
  assert.equal(attempt.operation_id, projection.authority.id);
  assert.equal(attempt.step, `publish-retained-return:${canonicalCid}`);
  assert.equal(attempt.method, "plc.sendOperation");
  assert.equal(attempt.state, "dispatched");
  assert.equal(new URL(attempt.target).origin, origin);
  return {
    did: ready.did,
    predecessor: ready.predecessor,
    operationCid: canonicalCid,
    sendCount: fault.sendCount,
  };
}

// Synchronous on purpose: every durable fixture is re-read here and published
// before control returns, so no await can separate validation from the receipt.
export function publishManagedReturnFinal({
  did,
  readCut,
  readFault,
  readSends,
  canonicalCid,
  publish,
}) {
  const cut = readCut();
  const fault = readFault();
  const sends = readSends();
  assert.equal(cut.did, did);
  assert.equal(cut.operationCid, canonicalCid);
  assert.equal(cut.sendCount, 1);
  assert.equal(sends.binding, fault.binding);
  assert.equal(sends.sendCount, 1);
  assert.equal(fault.sendCount, 1);
  assert.equal(fault.operationCid, canonicalCid);
  assert.equal(fault.lastOperationCid, canonicalCid);
  assert.equal(fault.responseDrained, true);
  publish({ sendCount: fault.sendCount, fixtureSendCount: sends.sendCount });
}

export function validateManagedReturnRestart(before, after) {
  assert.deepEqual(after.operation, before.operation);
  assert.deepEqual(after.transfer, before.transfer);
  assert.deepEqual(after.placement, before.placement);
  assert.equal(after.authority.id, before.authority.id);
  assert.equal(after.attemptCount, 1);
  assert.equal(before.attemptCount, 1);
  assert.deepEqual(after.attempts, before.attempts);
}

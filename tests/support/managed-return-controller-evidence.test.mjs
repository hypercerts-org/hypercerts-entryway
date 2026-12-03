import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  validateManagedReturnCut,
  validateManagedReturnRestart,
} from "./managed-return-controller-evidence.mjs";

function fixture() {
  const ready = {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    predecessor: "prior",
    signingKey: "did:key:zfixture",
    endpoint: "https://a.example",
  };
  const origin = "https://plc.example";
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
  const fault = {
    binding,
    responseDrained: true,
    sendCount: 1,
    operationCid: "cid",
    lastOperationCid: "cid",
  };
  const projection = {
    operation: {
      id: "move",
      did: ready.did,
      authorityOperationId: "authority",
      predecessor: "prior",
      plcOpCid: "cid",
    },
    authority: { id: "authority" },
    transfer: {
      did: ready.did,
      operation_id: "move",
      transfer_kind: "managed",
    },
    placement: { id: "placement", operation_id: "authority" },
    attemptCount: 1,
    attempts: [
      {
        id: "attempt",
        operation_id: "authority",
        execution_attempt_id: "execution",
        step: "publish-retained-return:cid",
        target: `${origin}/`,
        method: "plc.sendOperation",
        state: "dispatched",
      },
    ],
  };
  return { ready, origin, fault, projection, canonicalCid: "cid" };
}

test("cut requires the exact drained success, canonical head and owned saved attempt", () => {
  const input = fixture();
  assert.deepEqual(validateManagedReturnCut(input), {
    did: input.ready.did,
    predecessor: "prior",
    operationCid: "cid",
    sendCount: 1,
  });
  for (const change of [
    { canonicalCid: "other" },
    { fault: { ...input.fault, sendCount: 2 } },
    { fault: { ...input.fault, responseDrained: false } },
    { fault: { ...input.fault, binding: "foreign" } },
    { projection: { ...input.projection, attemptCount: 2 } },
    {
      projection: {
        ...input.projection,
        transfer: { ...input.projection.transfer, operation_id: "foreign" },
      },
    },
    {
      projection: {
        ...input.projection,
        attempts: [
          {
            ...input.projection.attempts[0],
            target: "https://foreign.example",
          },
        ],
      },
    },
  ])
    assert.throws(() => validateManagedReturnCut({ ...input, ...change }));
});

test("restart refuses replaced operations, attempts, placement and transfer", () => {
  const { projection } = fixture();
  validateManagedReturnRestart(projection, structuredClone(projection));
  for (const change of [
    { operation: { ...projection.operation, id: "foreign" } },
    { placement: { ...projection.placement, id: "foreign" } },
    { transfer: null },
    { authority: { id: "foreign" } },
    { attempts: [{ ...projection.attempts[0], id: "foreign" }] },
  ])
    assert.throws(() =>
      validateManagedReturnRestart(projection, {
        ...structuredClone(projection),
        ...change,
      }),
    );
});

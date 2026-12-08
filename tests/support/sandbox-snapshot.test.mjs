import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { hasSnapshot, snapshotFingerprint } from "./sandbox-snapshot.mjs";

const root = resolve(import.meta.dirname, "../..");

test("snapshotFingerprint is deterministic and sensitive to profile and project", () => {
  const a = snapshotFingerprint(root, {
    project: "hypercerts-entryway-slot-journeys",
    subnet: "172.30.242.0/24",
    backend: "sqlite",
    deploymentMode: "single-node",
    nodeCount: "1",
  });
  const b = snapshotFingerprint(root, {
    project: "hypercerts-entryway-slot-journeys",
    subnet: "172.30.242.0/24",
    backend: "sqlite",
    deploymentMode: "single-node",
    nodeCount: "1",
  });
  const pg = snapshotFingerprint(root, {
    project: "hypercerts-entryway-slot-journeys",
    subnet: "172.30.242.0/24",
    backend: "postgresql",
    deploymentMode: "single-node",
    nodeCount: "1",
  });
  const otherSlot = snapshotFingerprint(root, {
    project: "hypercerts-entryway-slot-registry",
    subnet: "172.30.244.0/24",
    backend: "sqlite",
    deploymentMode: "single-node",
    nodeCount: "1",
  });
  assert.match(a, /^[0-9a-f]{24}$/);
  assert.equal(a, b);
  assert.notEqual(a, pg);
  assert.notEqual(a, otherSlot);
});

test("hasSnapshot always returns false in CI environments", () => {
  const prevCi = process.env.CI;
  process.env.CI = "true";
  try {
    assert.equal(
      hasSnapshot({
        root,
        project: "hypercerts-entryway-slot-journeys",
        subnet: "172.30.242.0/24",
        profile: { backend: "sqlite" },
      }),
      false,
    );
  } finally {
    if (prevCi === undefined) delete process.env.CI;
    else process.env.CI = prevCi;
  }
});

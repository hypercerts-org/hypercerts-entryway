import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  hasSnapshot,
  rebindReportMounts,
  snapshotFingerprint,
} from "./sandbox-snapshot.mjs";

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

test("rebindReportMounts rewrites archived report mounts in compose.yaml and stacks", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "snapshot-rebind-"));
  try {
    mkdirSync(join(sandbox, "stacks"));
    writeFileSync(
      join(sandbox, "compose.yaml"),
      "volumes:\n  - /old/reports:/app/artifacts:z\n",
    );
    writeFileSync(
      join(sandbox, "stacks/hypercerts-entryway.yaml"),
      "volumes:\n  - /old/reports:/app/artifacts:z\n",
    );
    rebindReportMounts(sandbox, "/old/reports", "/new/reports");
    assert.match(
      readFileSync(join(sandbox, "compose.yaml"), "utf8"),
      /\/new\/reports:\/app\/artifacts:z/,
    );
    assert.match(
      readFileSync(join(sandbox, "stacks/hypercerts-entryway.yaml"), "utf8"),
      /\/new\/reports:\/app\/artifacts:z/,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

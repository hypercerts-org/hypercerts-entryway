import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Mirrors the launcher: an unguessable 24-character private directory.
function privateAllocation(root) {
  const path = join(
    root,
    "tests/.runtime",
    `managed-return-${randomBytes(12).toString("hex")}`,
  );
  mkdirSync(path, { mode: 0o700 });
  return path;
}

const source = new URL("./managed-return-owner-guard.mjs", import.meta.url);
const token = "a".repeat(64);

function allocate(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "return-owner-root-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "tests/support"), { recursive: true });
  mkdirSync(join(root, "tests/.runtime"), { recursive: true });
  const guard = join(root, "tests/support/managed-return-owner-guard.mjs");
  copyFileSync(source, guard);
  const allocation = privateAllocation(root);
  const sandbox = join(allocation, "atmosphereinabox");
  const path = join(allocation, "managed-return-owner.json");
  const project = `hypercerts-entryway-group-${createHash("sha256")
    .update(basename(allocation))
    .digest("hex")
    .slice(0, 32)}`;
  writeFileSync(path, JSON.stringify({ project, sandbox, token }), {
    mode: 0o600,
  });
  const check = (
    selectedPath,
    selectedProject,
    selectedSandbox,
    environment = { MANAGED_RETURN_ALLOCATION_TOKEN: token },
  ) =>
    spawnSync(
      process.execPath,
      [guard, selectedPath, selectedProject, selectedSandbox],
      { encoding: "utf8", env: { PATH: process.env.PATH, ...environment } },
    ).status;
  return { root, allocation, sandbox, path, project, check };
}

test("managed return guard accepts only the private canonical tokenized allocation", (t) => {
  const { root, allocation, sandbox, path, project, check } = allocate(t);
  assert.equal(check(path, project, sandbox), 0);
  assert.notEqual(check(path, "hypercerts-entryway-group-foreign", sandbox), 0);
  assert.notEqual(check(path, project, join(allocation, "foreign")), 0);
  assert.notEqual(check(path, project, sandbox, {}), 0, "missing token");
  assert.notEqual(
    check(path, project, sandbox, {
      MANAGED_RETURN_ALLOCATION_TOKEN: "b".repeat(64),
    }),
    0,
    "wrong token",
  );
  mkdirSync(join(root, "foreign"));
  symlinkSync(join(root, "foreign"), sandbox);
  assert.notEqual(check(path, project, sandbox), 0, "symlinked checkout");
  rmSync(sandbox);
  chmodSync(path, 0o644);
  assert.notEqual(check(path, project, sandbox), 0, "group-readable manifest");
});

test("managed return guard rejects guessable or foreign allocation directories", (t) => {
  const { root, allocation, sandbox, path, project, check } = allocate(t);
  const guessable = join(root, "tests/.runtime/hypercerts-entryway-e2e.ABCDEF");
  mkdirSync(guessable, { mode: 0o700 });
  assert.notEqual(
    check(
      join(guessable, "managed-return-owner.json"),
      project,
      join(guessable, "atmosphereinabox"),
    ),
    0,
  );
  chmodSync(allocation, 0o755);
  assert.notEqual(check(path, project, sandbox), 0, "open allocation mode");
});

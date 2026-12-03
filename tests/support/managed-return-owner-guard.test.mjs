import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const guard = new URL("./managed-return-owner-guard.mjs", import.meta.url);
test("managed return guard accepts only the private matching project and sandbox", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "return-owner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "owner.json");
  const sandbox = join(directory, "sandbox");
  const project = "hypercerts-entryway-group-fixture";
  writeFileSync(path, JSON.stringify({ project, sandbox }), { mode: 0o600 });
  const check = (selectedProject, selectedSandbox) =>
    spawnSync(
      process.execPath,
      [guard.pathname, path, selectedProject, selectedSandbox],
      { encoding: "utf8" },
    ).status;
  assert.equal(check(project, sandbox), 0);
  assert.notEqual(check("hypercerts-entryway-group-foreign", sandbox), 0);
  assert.notEqual(check(project, join(directory, "foreign")), 0);
  chmodSync(path, 0o644);
  assert.notEqual(check(project, sandbox), 0);
});

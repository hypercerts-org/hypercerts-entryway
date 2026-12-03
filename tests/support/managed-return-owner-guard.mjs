// Test-only guard for operators controlling one disposable managed-return project.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [path, project, sandbox] = process.argv.slice(2);
assert.ok(path && project && sandbox, "ManagedReturnOwnerRequired");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const runtime = join(root, "tests/.runtime");
assert.equal(realpathSync(runtime), runtime);
const allocation = dirname(sandbox);
assert.equal(dirname(allocation), runtime);
assert.match(basename(allocation), /^managed-return-[A-Za-z0-9]{24}$/);
const allocationStat = lstatSync(allocation);
assert.ok(
  allocationStat.isDirectory() &&
    allocationStat.uid === process.getuid() &&
    (allocationStat.mode & 0o077) === 0,
);
assert.equal(realpathSync(allocation), allocation);
assert.equal(sandbox, join(allocation, "atmosphereinabox"));
if (existsSync(sandbox)) {
  assert.ok(lstatSync(sandbox).isDirectory());
  assert.equal(realpathSync(sandbox), sandbox);
}
assert.equal(path, join(allocation, "managed-return-owner.json"));
const expected = `hypercerts-entryway-group-${createHash("sha256").update(basename(allocation)).digest("hex").slice(0, 32)}`;
assert.equal(project, expected);
const stat = lstatSync(path);
assert.ok(
  stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
  "InvalidManagedReturnOwner",
);
const owner = JSON.parse(readFileSync(path, "utf8"));
assert.equal(owner.project, project);
assert.equal(owner.sandbox, sandbox);
assert.ok(
  /^[a-f0-9]{64}$/.test(process.env.MANAGED_RETURN_ALLOCATION_TOKEN ?? ""),
);
assert.ok(
  owner.token === process.env.MANAGED_RETURN_ALLOCATION_TOKEN,
  "ManagedReturnAllocationTokenMismatch",
);

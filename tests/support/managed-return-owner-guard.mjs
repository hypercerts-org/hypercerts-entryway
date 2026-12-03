// Test-only guard for operators controlling one disposable managed-return project.
import assert from "node:assert/strict";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

const [path, project, sandbox] = process.argv.slice(2);
assert.ok(path && project && sandbox, "ManagedReturnOwnerRequired");
const stat = lstatSync(path);
assert.ok(
  stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
  "InvalidManagedReturnOwner",
);
const owner = JSON.parse(readFileSync(path, "utf8"));
assert.equal(owner.project, project);
assert.equal(owner.sandbox, sandbox);
assert.equal(realpathSync(dirname(path)), realpathSync(dirname(sandbox)));

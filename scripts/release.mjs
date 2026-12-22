#!/usr/bin/env node

// Tag the checked-out Changesets version once its version declarations agree.
// The Release workflow runs this on a merged version pull request, and as the
// Changesets publish script on a manual run; it tags only the runner's checkout,
// and the workflow pushes the tag after re-checking it.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const { version } = JSON.parse(
  readFileSync(resolve(root, "package.json"), "utf8"),
);
const tag = `v${version}`;

// Children inherit the environment: changesets/action detects a release from the
// report `changeset git-tag` writes to the CHANGESETS_OUTPUT path it sets.
function run(command, args) {
  execFileSync(command, args, { cwd: root, stdio: "inherit" });
}

const existing = execFileSync("/usr/bin/git", ["tag", "--list", tag], {
  cwd: root,
  encoding: "utf8",
}).trim();

// An already-released version keeps its tag on the earlier release commit, so a
// later run without pending Changesets has nothing to tag.
if (existing) {
  console.log(`${tag} already exists; nothing to release`);
} else {
  run("node", ["scripts/check-release-version.mjs"]);
  run("node", ["node_modules/@changesets/cli/bin.js", "git-tag"]);
  run("node", ["scripts/check-release-version.mjs", "--require-tag"]);
}

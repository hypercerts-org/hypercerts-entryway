#!/usr/bin/env node

// Verify that every checked-in version declaration agrees with package.json
// before and after the Release workflow tags a version. With --require-tag,
// v<version> must also resolve to the checked-out release commit.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const requireTag = args.includes("--require-tag");
if (args.some((arg) => arg !== "--require-tag")) {
  throw new Error(
    "usage: node scripts/check-release-version.mjs [--require-tag]",
  );
}

function json(path) {
  return JSON.parse(readFileSync(resolve(root, path), "utf8"));
}

const expected = json("package.json").version;
const tag = `v${expected}`;
const lock = json("package-lock.json");
const errors = [];

// Report every mismatch so one failed run names everything to repair.
for (const [label, actual] of [
  ["package-lock.json version", lock.version],
  ["package-lock.json root package version", lock.packages?.[""]?.version],
]) {
  if (actual !== expected) {
    errors.push(
      `${label} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
    );
  }
}

if (requireTag && errors.length === 0) {
  const git = (...gitArgs) =>
    execFileSync("/usr/bin/git", gitArgs, {
      cwd: root,
      encoding: "utf8",
    }).trim();
  try {
    const target = git("rev-parse", "--verify", `${tag}^{commit}`);
    const head = git("rev-parse", "HEAD");
    if (target !== head)
      errors.push(`${tag} points to ${target}, expected HEAD ${head}`);
  } catch {
    errors.push(`required tag ${tag} does not resolve to a commit`);
  }
}

if (errors.length > 0) {
  throw new Error(`release version check failed:\n- ${errors.join("\n- ")}`);
}

console.log(`release version declarations match ${tag}`);

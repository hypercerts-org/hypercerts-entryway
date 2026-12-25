import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

// Contracts that require a live AiaB sandbox (or explicit opt-in sandbox env).
// Everything else under tests/contracts/ runs natively offline on SQLite.
const liveContracts = new Set([
  "contracts.test.mjs",
  "phase2.test.mjs",
  "incoming-public-mechanisms.test.mjs",
  "incoming-arrival-live.test.mjs",
  "public-plc-qualification.test.mjs",
  "independent-recovery-live.test.mjs",
  "spaces-qualification.test.mjs",
  "spaces-upgrade-drill.test.mjs",
]);

// Core live contracts run during `./tests/local.sh contracts` (opt-in live
// suites above have their own dedicated launcher targets).
const defaultLiveContracts = new Set(["contracts.test.mjs", "phase2.test.mjs"]);

// Offline contracts executed by dedicated npm scripts (separate isolation or
// static architecture check) so `test:unit` does not run them twice.
const isolatedContracts = new Set([
  "architecture.test.mjs",
  "incoming-arrival-reconciliation.test.mjs",
]);

function walkFeatureTests(root, directory, files) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walkFeatureTests(root, path, files);
    else if (entry.name.endsWith(".test.mjs")) files.push(relative(root, path));
  }
}

function shouldIncludeContract(name, { unit, live }) {
  if (live) return defaultLiveContracts.has(name);
  if (unit) return !liveContracts.has(name) && !isolatedContracts.has(name);
  return true;
}

/** One discovery path for local commands and managed JUnit runs. */
export function discoverContracts(
  root = resolve("."),
  { unit = false, live = false } = {},
) {
  if (unit && live) throw new Error("Cannot combine unit and live discovery");
  const files = [];
  if (!live) walkFeatureTests(root, join(root, "src"), files);
  for (const entry of readdirSync(join(root, "tests/contracts"), {
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !entry.name.endsWith(".test.mjs")) continue;
    if (shouldIncludeContract(entry.name, { unit, live })) {
      files.push(join("tests/contracts", entry.name));
    }
  }
  return files.sort();
}

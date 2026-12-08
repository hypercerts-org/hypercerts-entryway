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

/** One discovery path for local commands and managed JUnit runs. */
export function discoverContracts(
  root = resolve("."),
  { unit = false, live = false } = {},
) {
  if (unit && live) throw new Error("Cannot combine unit and live discovery");
  const files = [];
  if (!live) {
    const walk = (directory) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".test.mjs"))
          files.push(relative(root, path));
      }
    };
    walk(join(root, "src"));
  }
  for (const entry of readdirSync(join(root, "tests/contracts"), {
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !entry.name.endsWith(".test.mjs")) continue;
    if (live) {
      if (defaultLiveContracts.has(entry.name))
        files.push(join("tests/contracts", entry.name));
    } else if (unit) {
      if (
        !liveContracts.has(entry.name) &&
        !isolatedContracts.has(entry.name)
      ) {
        files.push(join("tests/contracts", entry.name));
      }
    } else {
      files.push(join("tests/contracts", entry.name));
    }
  }
  return files.sort();
}

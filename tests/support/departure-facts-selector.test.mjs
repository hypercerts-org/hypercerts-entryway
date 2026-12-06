// The DEPARTURE_FACTS=1 selector of tests/playwright.config.mjs lists the
// departure-facts build suite and nothing else, and no other selection (the
// default run included) lists it. `--list` loads the spec files without a
// browser or a sandbox, so this runs on a bare host.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");
const SELECTORS = [
  "INCOMING_PUBLIC_JOURNEY",
  "INCOMING_PUBLIC_SHAPES",
  "INCOMING_LATE_CUTOVER",
  "INCOMING_GOAT_JOURNEY",
  "INCOMING_MOOVER_JOURNEY",
  "INCOMING_PUBLIC_FAILURES",
  "TRANSFER_HISTORY",
  "PUBLIC_BROWSER_TESTS",
  "DEPARTURE_FACTS",
];

function list(selected) {
  const env = { ...process.env };
  for (const name of SELECTORS) delete env[name];
  Object.assign(env, selected);
  const result = spawnSync(
    "npx",
    [
      "--no-install",
      "playwright",
      "test",
      "--config",
      "tests/playwright.config.mjs",
      "--list",
    ],
    { cwd: root, env, encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout
    .split("\n")
    .filter((line) => /\.spec\.mjs:\d+:\d+/.test(line))
    .map((line) => line.match(/› ([^›]+\.spec\.mjs)/)?.[1]);
}

test("DEPARTURE_FACTS=1 lists only the departure-facts build suite", () => {
  const files = list({ DEPARTURE_FACTS: "1" });
  assert.ok(files.length >= 1);
  assert.deepEqual([...new Set(files)], ["departure-facts.spec.mjs"]);
});

test("no other selection, and not the default run, lists the departure-facts suite", () => {
  assert.equal(list({}).includes("departure-facts.spec.mjs"), false);
  assert.equal(
    list({ INCOMING_PUBLIC_JOURNEY: "1" }).includes("departure-facts.spec.mjs"),
    false,
  );
  // An explicit selector wins over DEPARTURE_FACTS: one suite per run.
  assert.equal(
    list({ DEPARTURE_FACTS: "1", INCOMING_GOAT_JOURNEY: "1" }).includes(
      "departure-facts.spec.mjs",
    ),
    false,
  );
});

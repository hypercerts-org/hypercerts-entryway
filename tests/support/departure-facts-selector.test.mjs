// The DEPARTURE_FACTS=1 selector of tests/playwright.config.mjs selects the
// departure-facts build suite and nothing else, and no other selection (the
// default run included) selects it. `--list` loads the spec files without a
// browser or a sandbox; the departure-facts spec imports nothing that reads the
// sandbox configuration at load time, so it lists on a bare host. The other
// specs do read it, which is why the other selections are checked on the
// config's own `testMatch` instead.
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

function environment(selected) {
  const env = { ...process.env };
  for (const name of SELECTORS) delete env[name];
  return Object.assign(env, selected);
}

function testMatchFor(selected) {
  const result = spawnSync(
    "node",
    [
      "--input-type=module",
      "-e",
      "const c = (await import(process.argv[1])).default; console.log(JSON.stringify([c.testMatch, c.timeout]))",
      resolve(root, "tests/playwright.config.mjs"),
    ],
    { cwd: root, env: environment(selected), encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("DEPARTURE_FACTS=1 lists only the departure-facts build suite", () => {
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
    {
      cwd: root,
      env: environment({ DEPARTURE_FACTS: "1" }),
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const files = result.stdout
    .split("\n")
    .filter((line) => /\.spec\.mjs:\d+:\d+/.test(line))
    .map((line) => line.match(/([\w-]+\.spec\.mjs):/)?.[1]);
  assert.ok(files.length >= 1);
  assert.deepEqual([...new Set(files)], ["departure-facts.spec.mjs"]);
});

test("the selector chooses one suite, with its own long timeout", () => {
  const [match, timeout] = testMatchFor({ DEPARTURE_FACTS: "1" });
  assert.equal(match, "departure-facts.spec.mjs");
  assert.ok(timeout >= 900_000);
});

test("no other selection, and not the default run, selects the departure-facts suite", () => {
  const [byDefault, defaultTimeout] = testMatchFor({});
  assert.ok(Array.isArray(byDefault));
  assert.equal(byDefault.includes("departure-facts.spec.mjs"), false);
  assert.ok(defaultTimeout <= 90_000);
  // An explicit selector wins over DEPARTURE_FACTS, and keeps its own timeout.
  const [explicit, explicitTimeout] = testMatchFor({
    DEPARTURE_FACTS: "1",
    INCOMING_GOAT_JOURNEY: "1",
  });
  assert.equal(explicit, "incoming-goat-journey.spec.mjs");
  assert.ok(explicitTimeout <= 90_000);
});

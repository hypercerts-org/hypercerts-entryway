// Offline reporter regression: no browser or network services are started.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const playwright = new URL(
  "../../node_modules/@playwright/test/cli.js",
  import.meta.url,
);
const playwrightTest = new URL(
  "../../node_modules/@playwright/test/index.mjs",
  import.meta.url,
);
const helper = new URL("./managed-return-secret-input.mjs", import.meta.url);
test("intentional reporter failure does not expose a synthetic secret argument", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "return-reporter-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "playwright.config.cjs");
  writeFileSync(
    config,
    `module.exports = { testDir: ${JSON.stringify(directory)}, reporter: 'line' };\n`,
  );
  writeFileSync(
    join(directory, "reporter.spec.mjs"),
    `import { test } from ${JSON.stringify(playwrightTest.href)};\nimport { fillManagedReturnSecret } from ${JSON.stringify(helper.href)};\ntest('synthetic evaluate failure', async () => { const locator = { evaluate: async () => test.step('locator.evaluate', () => { throw new Error('injected fixture failure'); }) }; await fillManagedReturnSecret(locator, process.env.SYNTHETIC_OTP); });\n`,
  );
  const sentinel = "synthetic-secret-94728631";
  const result = spawnSync(
    process.execPath,
    [playwright.pathname, "test", "--config", config],
    {
      env: { ...process.env, SYNTHETIC_OTP: sentinel, NO_COLOR: "1" },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /injected fixture failure/);
  assert.equal((result.stdout + result.stderr).includes(sentinel), false);
});

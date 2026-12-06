// The host-side slots of the departure-facts group (unit B0-U2b): they start the
// build in the browser image and the legs and the observation in the test image
// through Compose. Docker is a stub on PATH; nothing here reaches a daemon.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hermeticDockerEnv } from "./helpers/hermetic-docker-env.mjs";

const root = resolve(import.meta.dirname, "../..");
const SECRET = "sidecar-secret-value-0123456789";
const TOKEN = "t".repeat(64);
const HELPER_LABEL = "com.hypercerts.entryway.departure-facts-helper";

function newHarness(mode = "ok") {
  const dir = mkdtempSync(join(tmpdir(), "departure-slots-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const checkout = join(dir, "checkout");
  const report = join(dir, "report");
  const bundle = join(dir, "bundle");
  const receipts = join(report, "receipts");
  for (const path of [checkout, report, bundle, receipts]) mkdirSync(path);
  writeFileSync(join(checkout, "incoming-access.json"), "{}");
  const calls = join(dir, "calls");
  // The stub records its arguments (one per line, then a blank line). In "ok"
  // mode it plays the container: it writes the files the build produces into
  // the bind-mounted bundle and receipts directories.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/bash
{ printf '%s\\n' "$@"; echo; } >> "$MOCK_CALLS"
bundle=''; receipts=''
for arg in "$@"; do
  case "$arg" in
    *:/run/departure-facts/bundle*) bundle="\${arg%%:*}";;
    *:/run/departure-facts/receipts*) receipts="\${arg%%:*}";;
  esac
done
case "$MODE" in
  hang) trap 'touch "$MOCK_DIR/terminated"; exit 143' TERM; touch "$MOCK_DIR/started"; while :; do sleep 0.1; done;;
  fail) exit 3;;
  build-ok)
    printf '{}' > "$bundle/facts.json"; printf '{"accounts":{}}' > "$bundle/sidecar.json"; chmod 644 "$bundle/sidecar.json"
    printf '{"rows":[]}' > "$receipts/rows-build.json"; exit 0;;
  build-missing) printf '{}' > "$bundle/facts.json"; exit 0;;
  observe-ok) printf '{}' > "$bundle/observed.json"; exit 0;;
  *) exit 0;;
esac
`,
    { mode: 0o755 },
  );
  const env = hermeticDockerEnv({
    PATH: `${bin}:${process.env.PATH}`,
    MOCK_CALLS: calls,
    MOCK_DIR: dir,
    MODE: mode,
    SANDBOX_PROJECT: "hypercerts-entryway-test",
    SANDBOX_CHECKOUT: checkout,
    DOCKER_CONTEXT: "rootless",
    ACCEPTANCE_REPORT_DIR: report,
    DEPARTURE_FACTS_ALLOCATION_TOKEN: TOKEN,
    DEPARTURE_FACTS_SECRET_PROBE: SECRET,
  });
  return { dir, env, bundle, receipts, report, calls };
}

const argvOf = (harness) =>
  readFileSync(harness.calls, "utf8")
    .split("\n\n")
    .filter(Boolean)
    .map((block) => block.split("\n"));

const run = (harness, script, args) =>
  spawnSync("node", [join(root, "tests/support", script), ...args], {
    env: harness.env,
    encoding: "utf8",
  });

const volumes = (argv) =>
  argv.flatMap((arg, index) => (arg === "--volume" ? [argv[index + 1]] : []));
const envs = (argv) =>
  argv.flatMap((arg, index) => (arg === "-e" ? [argv[index + 1]] : []));

test("a leg runs in the test image, with the bundle read-only and only the receipts writable", () => {
  const harness = newHarness();
  try {
    const result = run(harness, "departure-facts-leg.mjs", [
      "A",
      harness.bundle,
      harness.receipts,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const [argv] = argvOf(harness);
    const joined = argv.join(" ");
    assert.deepEqual(argv.slice(0, 6), [
      "--context",
      "rootless",
      "compose",
      "--project-name",
      "hypercerts-entryway-test",
      "-f",
    ]);
    assert.ok(joined.includes(`${harness.dir}/checkout/compose.yaml`));
    assert.ok(
      joined.includes("tests/atmosphere/stacks/incoming-source-mail.yaml"),
    );
    assert.ok(joined.includes(" run --rm --no-deps "));
    assert.ok(argv.includes(`${HELPER_LABEL}=${TOKEN}`));
    assert.deepEqual(
      volumes(argv).sort(),
      [
        `${harness.bundle}:/run/departure-facts/bundle:ro`,
        `${harness.receipts}:/run/departure-facts/receipts`,
        `${harness.dir}/checkout/incoming-access.json:/run/incoming-access.json:ro`,
      ].sort(),
    );
    assert.deepEqual(envs(argv), [
      "INCOMING_ACCESS_PATH=/run/incoming-access.json",
    ]);
    const service = argv.indexOf("test");
    assert.deepEqual(argv.slice(service), [
      "test",
      "node",
      "tests/support/departure-facts-run.mjs",
      "A",
      "/run/departure-facts/bundle",
      "/run/departure-facts/receipts",
    ]);
    // Nothing privileged, no host network, no host path outside the mounts.
    assert.doesNotMatch(
      joined,
      /--privileged|--network|--pid|--cap-add|--user/,
    );
    assert.equal(joined.includes(SECRET), false);
  } finally {
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test("the exit status of the container is the leg's exit status", () => {
  const harness = newHarness("fail");
  try {
    const result = run(harness, "departure-facts-leg.mjs", [
      "B",
      harness.bundle,
      harness.receipts,
    ]);
    assert.equal(result.status, 3);
  } finally {
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test("a signal stops the container's client and the slot exits 143", async () => {
  const harness = newHarness("hang");
  try {
    const child = spawn(
      "node",
      [
        join(root, "tests/support/departure-facts-leg.mjs"),
        "X",
        harness.bundle,
        harness.receipts,
      ],
      { env: harness.env, stdio: "ignore" },
    );
    const exited = new Promise((done) =>
      child.on("exit", (code, signal) => done({ code, signal })),
    );
    for (
      let waited = 0;
      !existsSync(join(harness.dir, "started")) && waited < 50;
      waited += 1
    )
      await delay(100);
    assert.ok(existsSync(join(harness.dir, "started")));
    child.kill("SIGTERM");
    const outcome = await exited;
    assert.equal(outcome.code, 143);
    await delay(200);
    assert.ok(existsSync(join(harness.dir, "terminated")));
  } finally {
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test("a slot refuses an unknown leg, relative paths and a missing allocation", () => {
  const harness = newHarness();
  try {
    assert.equal(
      run(harness, "departure-facts-leg.mjs", [
        "Z",
        harness.bundle,
        harness.receipts,
      ]).status,
      2,
    );
    assert.equal(
      run(harness, "departure-facts-leg.mjs", ["A", "bundle", harness.receipts])
        .status,
      2,
    );
    const result = spawnSync(
      "node",
      [
        join(root, "tests/support/departure-facts-leg.mjs"),
        "A",
        harness.bundle,
        harness.receipts,
      ],
      {
        env: { ...harness.env, DEPARTURE_FACTS_ALLOCATION_TOKEN: "" },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 2);
    assert.match(result.stderr, /code=DEPARTURE_FACTS_ALLOCATION/);
    assert.equal(existsSync(harness.calls), false);
  } finally {
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test("the build runs the browser suite selected by DEPARTURE_FACTS=1 and secures the sidecar", () => {
  const harness = newHarness("build-ok");
  try {
    const result = run(harness, "departure-facts-build.mjs", [
      "build",
      harness.bundle,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const [argv] = argvOf(harness);
    assert.deepEqual(
      volumes(argv).sort(),
      [
        `${harness.bundle}:/run/departure-facts/bundle`,
        `${harness.receipts}:/run/departure-facts/receipts`,
        `${harness.dir}/checkout/incoming-access.json:/run/incoming-access.json:ro`,
      ].sort(),
    );
    assert.deepEqual(envs(argv).sort(), [
      "DEPARTURE_FACTS=1",
      "DEPARTURE_FACTS_BUNDLE=/run/departure-facts/bundle",
      "DEPARTURE_FACTS_RECEIPTS=/run/departure-facts/receipts",
      "INCOMING_ACCESS_PATH=/run/incoming-access.json",
    ]);
    const browser = argv.indexOf("browser");
    assert.deepEqual(argv.slice(browser), [
      "browser",
      "npx",
      "--no-install",
      "playwright",
      "test",
      "--config",
      "tests/playwright.config.mjs",
    ]);
    assert.equal(
      statSync(join(harness.bundle, "sidecar.json")).mode & 0o777,
      0o600,
    );
    assert.match(result.stdout, /departure-facts build-slot=written/);
  } finally {
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test("a build that leaves out the facts, the sidecar or the banked rows fails with a fixed code", () => {
  const harness = newHarness("build-missing");
  try {
    const result = run(harness, "departure-facts-build.mjs", [
      "build",
      harness.bundle,
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /code=DEPARTURE_FACTS_BUILD_OUTPUT/);
    assert.equal(result.stderr.includes(harness.bundle), false);
  } finally {
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test("the observation runs in the test image with the bundle writable and no receipts", () => {
  const harness = newHarness("observe-ok");
  try {
    const result = run(harness, "departure-facts-build.mjs", [
      "observe",
      harness.bundle,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const [argv] = argvOf(harness);
    assert.deepEqual(argv.slice(argv.indexOf("test")), [
      "test",
      "node",
      "tests/support/departure-facts-run.mjs",
      "observe",
      "/run/departure-facts/bundle",
    ]);
    assert.ok(
      volumes(argv).includes(`${harness.bundle}:/run/departure-facts/bundle`),
    );
    assert.ok(existsSync(join(harness.bundle, "observed.json")));
    chmodSync(harness.bundle, 0o700);
  } finally {
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

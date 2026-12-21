import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { parse } from "yaml";
import { hermeticDockerEnv } from "./helpers/hermetic-docker-env.mjs";
import {
  controlWrongOrigin,
  forkRevision,
  sandboxRevision,
  departureRunnerLifetimeSeconds,
} from "./outgoing-moover-gate.mjs";

// Drives the real prepare-outgoing-moover.sh in a throwaway root with docker,
// git, python3 and the inspection launcher replaced by logging stubs. Nothing
// here starts a container or touches the network.
const realRoot = resolve(import.meta.dirname, "../..");
const script = readFileSync(
  join(realRoot, "tests/support/prepare-outgoing-moover.sh"),
  "utf8",
);
const project = "hypercerts-entryway-tech690-departure-abcdefghijkl";
const revision = "1".repeat(40);
const forkImageId = `sha256:${"7".repeat(64)}`;
const dockerfile = "tests/support/pds-moover/Dockerfile";
const dockerfileBytes = "FROM scratch\n";
const realNode = process.execPath;
const realTar = spawnSync("which", ["tar"], { encoding: "utf8" }).stdout.trim();

const stub = (body) => `#!/bin/bash\n${body}`;

function prepare({
  args = [project, revision],
  head = revision,
  dirty = false,
  endpoint = `unix:///run/user/${process.getuid()}/docker.sock`,
  security = '["name=seccomp","name=rootless"]',
  existing = "",
  upFails = false,
  resource = "",
  preexisting = null,
  recordedImage = forkImageId,
  archiveDockerfile = dockerfileBytes,
  extraEnv = {},
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "prepare-moover-"));
  const root = join(dir, "root");
  const bin = join(dir, "bin");
  const log = join(dir, "calls.log");
  const archive = join(dir, "archive");
  for (const path of [
    join(root, "tests/support"),
    join(root, "tests/atmosphere"),
    join(root, "scripts"),
    bin,
    join(archive, "tests/support/pds-moover"),
  ])
    mkdirSync(path, { recursive: true });
  copyFileSync(
    join(realRoot, "tests/support/prepare-outgoing-moover.sh"),
    join(root, "tests/support/prepare-outgoing-moover.sh"),
  );
  // The gate resolves its own dependencies from the real checkout.
  symlinkSync(
    join(realRoot, "tests/support/outgoing-moover-gate.mjs"),
    join(root, "tests/support/outgoing-moover-gate.mjs"),
  );
  writeFileSync(join(root, "tests/atmosphere/PIN"), `${sandboxRevision}\n`);
  writeFileSync(join(archive, dockerfile), archiveDockerfile);
  const sandboxPath = join(root, "tests/.runtime", project);
  if (preexisting !== null) {
    mkdirSync(join(root, "tests/.runtime"), { recursive: true });
    if (preexisting === "") mkdirSync(sandboxPath);
    else writeFileSync(`${sandboxPath}${preexisting}`, "x");
  }
  writeFileSync(
    join(archive, "tests/local.sh"),
    stub(`echo "local.sh $*" >> "$CALL_LOG"
echo "local-env TEST_IMAGES=\${TEST_IMAGES-unset}" >> "$CALL_LOG"
[[ "$1" != prepare ]] || mkdir -p "$SANDBOX_CHECKOUT"
[[ "$1 $UP_FAILS" != "up 1" ]] || exit 1
`),
  );
  spawnSync(realTar, ["-cf", join(dir, "archive.tar"), "-C", archive, "."]);
  const stubs = {
    docker: stub(`printf 'docker %s\\n' "$*" >> "$CALL_LOG"
case "$*" in
  *'context inspect'*) echo "$ENDPOINT" ;;
  *'info --format'*) echo "$SECURITY" ;;
  *' ls --format '*) printf '%s' "$EXISTING_TAGS" ;;
  *"$RESOURCE_KIND"*--filter*) [[ -z "$RESOURCE_KIND" ]] || echo abc123 ;;
  *' ls '*|*'ps --all'*) ;;
  *'buildx inspect'*) printf 'Driver: docker\\nEndpoint: rootless\\n' ;;
  *'image inspect --format {{.Id}} '*"-fork-ui:local") echo "$FORK_IMAGE_ID" ;;
esac
`),
    git: stub(`printf 'git %s\\n' "$*" >> "$CALL_LOG"
case "$*" in
  *'rev-parse HEAD'*) echo "$HEAD_REVISION" ;;
  *'status --porcelain'*) [[ "$DIRTY" != 1 ]] || echo ' M tests/x' ;;
  *' archive '*) cat "$ARCHIVE_TAR" ;;
  *' show '*) printf '%s' "$DOCKERFILE_BYTES" ;;
esac
`),
    python3: stub(`echo "python3 $*" >> "$CALL_LOG"\n`),
    node: stub(`if [[ "$*" == *run-outgoing-moover.mjs* ]]; then
  echo "inspect $*" >> "$CALL_LOG"
  echo '{}'
else
  exec "${realNode}" "$@"
fi
`),
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const result = spawnSync(
    "bash",
    [join(root, "tests/support/prepare-outgoing-moover.sh"), ...args],
    {
      encoding: "utf8",
      env: hermeticDockerEnv({
        // The gate refuses CI runners; the stub test must not inherit them.
        CI: "",
        GITHUB_ACTIONS: "",
        PATH: `${bin}:${process.env.PATH}`,
        CALL_LOG: log,
        ENDPOINT: endpoint,
        SECURITY: security,
        EXISTING_TAGS: existing,
        FORK_IMAGE_ID: recordedImage,
        RESOURCE_KIND: resource,
        HEAD_REVISION: head,
        DIRTY: dirty ? "1" : "0",
        UP_FAILS: upFails ? "1" : "0",
        ARCHIVE_TAR: join(dir, "archive.tar"),
        DOCKERFILE_BYTES: dockerfileBytes,
        ...extraEnv,
      }),
    },
  );
  const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
  return {
    ...result,
    calls,
    work: `${sandboxPath}-preparation`,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const controlOverlay = readFileSync(
  join(realRoot, "tests/support/outgoing-moover-control.compose.yaml"),
  "utf8",
);

const phases = (stdout) =>
  [...stdout.matchAll(/preparation phase=(\S+)/g)].map(([, name]) => name);

test("preparation runs its phases in the planned order and records the fork image", (t) => {
  const run = prepare();
  t.after(run.cleanup);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(phases(run.stdout), [
    "builder",
    "prepare",
    "up",
    "fork-build",
    "base-config",
    "overlay-config",
    "selected-images",
    "fixture-up",
    "idle-runner",
  ]);
  assert.match(run.stdout, /preparation complete; review .*no dispatch/);
  const localSteps = [...run.calls.matchAll(/^local\.sh (.+)$/gm)].map(
    ([, step]) => step,
  );
  assert.deepEqual(localSteps, ["prepare", "up"]);
  assert.ok(!/deno task sandbox|--no-deps pds3/.test(run.calls));
  assert.equal(
    readFileSync(join(run.work, "fork-image-id.txt"), "utf8"),
    `${forkImageId}\n`,
  );
  const build = run.calls.split("\n").find((l) => l.includes("buildx build"));
  const digest = spawnSync("sha256sum", { input: dockerfileBytes })
    .stdout.toString()
    .split(" ")[0];
  for (const part of [
    `--build-arg MOOVER_COMMIT=${forkRevision}`,
    `--label org.opencontainers.image.revision=${forkRevision}`,
    `--label local.entryway.dockerfile-sha256=${digest}`,
    `--tag ${project}-fork-ui:local`,
  ])
    assert.ok(build.includes(part), part);
  assert.ok(!build.includes("archive-sha256"));
  const idle = run.calls
    .split("\n")
    .find((l) => l.includes("--name") && l.includes("browser sleep"));
  assert.ok(idle.endsWith(`sleep ${departureRunnerLifetimeSeconds}`));
  assert.ok(
    run.calls.indexOf("--force-recreate entryway pds-moover") >
      run.calls.indexOf("local.sh up"),
  );
  // The launcher's own call: a line starting with the node stub's `inspect `
  // that carries the main --inspect arguments (the docker context and buildx
  // lines also contain the word "inspect" but never start with it).
  assert.ok(
    run.calls
      .split("\n")
      .some((l) =>
        new RegExp(
          `^inspect .*run-outgoing-moover\\.mjs --inspect \\S+ ${project}$`,
        ).test(l),
      ),
  );
});

test("a TEST_IMAGES selector in the caller's environment never reaches local.sh", (t) => {
  const run = prepare({ extraEnv: { TEST_IMAGES: "test" } });
  t.after(run.cleanup);
  assert.equal(run.status, 0, run.stderr);
  const seen = [...run.calls.matchAll(/^local-env TEST_IMAGES=(.*)$/gm)].map(
    ([, value]) => value,
  );
  assert.deepEqual(seen, ["unset", "unset"]);
});

test("preparation refuses before any phase when its preconditions fail", async (t) => {
  const cases = {
    "missing arguments": [{ args: [project] }, /expected PROJECT ENTRYWAY_SHA/],
    "four-argument old form": [
      { args: [project, revision, "/fork", "/aiab"] },
      /expected PROJECT ENTRYWAY_SHA/,
    ],
    "short revision": [
      { args: [project, "abc"] },
      /full reviewed Entryway SHA/,
    ],
    "not a departure project": [
      { args: ["hypercerts-entryway", revision] },
      /not a local rootless departure project/,
    ],
    "CI environment": [
      { extraEnv: { CI: "1" } },
      /not a local rootless departure project/,
    ],
    "GitHub Actions environment": [
      { extraEnv: { GITHUB_ACTIONS: "true" } },
      /not a local rootless departure project/,
    ],
    "DOCKER_HOST set": [
      { extraEnv: { DOCKER_HOST: "tcp://127.0.0.1:2375" } },
      /not a local rootless departure project/,
    ],
    "wrong HEAD": [{ head: "2".repeat(40) }, /not the reviewed clean snapshot/],
    "dirty tree": [{ dirty: true }, /not the reviewed clean snapshot/],
    "non-rootless endpoint": [
      { endpoint: "unix:///var/run/docker.sock" },
      /wrong Docker endpoint/,
    ],
    "non-rootless daemon": [
      { security: '["name=seccomp"]' },
      /not a rootless Docker daemon/,
    ],
    "existing project image tag": [
      { existing: `${project}-fork-ui\n` },
      /existing project image tags/,
    ],
    "Dockerfile differs from the snapshot": [
      { archiveDockerfile: "FROM x\n" },
      /Dockerfile differs from the reviewed snapshot/,
    ],
  };
  for (const [name, [options, reason]] of Object.entries(cases)) {
    await t.test(name, (u) => {
      const run = prepare(options);
      u.after(run.cleanup);
      assert.equal(run.status, 2, name);
      assert.match(run.stderr, reason, name);
      assert.ok(!/local\.sh|buildx build/.test(run.calls), name);
    });
  }
});

test("preparation refuses existing project resources of every kind", async (t) => {
  for (const kind of [
    "ps --all",
    "network ls",
    "volume ls",
    "image ls --quiet",
  ]) {
    await t.test(kind, (u) => {
      const run = prepare({ resource: kind });
      u.after(run.cleanup);
      assert.equal(run.status, 2);
      assert.match(run.stderr, /existing project resources/);
      assert.ok(!/local\.sh|buildx build/.test(run.calls));
    });
  }
});

test("a pre-existing sandbox, preparation directory or spent guard is refused", async (t) => {
  for (const suffix of ["", "-preparation", ".departure-spent"]) {
    await t.test(`path ${suffix || "sandbox"}`, (u) => {
      const run = prepare({ preexisting: suffix });
      u.after(run.cleanup);
      assert.equal(run.status, 2);
      assert.match(run.stderr, /already exists/);
      assert.ok(!/local\.sh|buildx build/.test(run.calls));
    });
  }
});

test("a failed local.sh up stops preparation and preserves the directory", (t) => {
  const run = prepare({ upFails: true });
  t.after(run.cleanup);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /phase up failed; preserve private preparation/);
  assert.deepEqual(phases(run.stdout), ["builder", "prepare", "up"]);
  assert.ok(existsSync(run.work));
  assert.ok(!existsSync(join(run.work, "fork-image-id.txt")));
  assert.ok(!/buildx build|--force-recreate/.test(run.calls));
});

test("a fork image whose ID cannot be recorded is refused", (t) => {
  const run = prepare({ recordedImage: "latest" });
  t.after(run.cleanup);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /fork image ID not recorded/);
  assert.ok(!/--force-recreate/.test(run.calls));
});

test("preparation keeps private receipts restrictive and produces readable runtime trees", () => {
  const at = (needle) => {
    const index = script.indexOf(needle);
    assert.ok(index >= 0, `missing from prepare script: ${needle}`);
    return index;
  };
  assert.ok(at("umask 077") < at("phase() {"));
  assert.ok(at("phase() {") < at("phase_readable() {"));
  const subshell = at('( umask 022; "$@" )');
  assert.ok(script.indexOf('> "$work/$name.log" 2>&1', subshell) > subshell);
  for (const phase of [
    "phase_readable prepare ",
    "phase_readable up ",
    "phase_readable fork-build ",
    "phase_readable fixture-up ",
  ])
    at(phase);
  assert.ok(at("( umask 022; tar -xf") < at('chmod -R a+rX "$work/entryway"'));
  assert.ok(at('chmod -R a+rX "$sandbox"') > at("phase_readable prepare "));
  assert.ok(at('chmod -R a+rX "$sandbox"') < at("phase_readable up "));
  for (const reverted of [
    "phase prepare ",
    "phase up ",
    "phase fork-build ",
    "phase fixture-up ",
  ])
    assert.equal(script.includes(reverted), false, reverted);
  assert.ok(
    at('> "$work/fingerprint.json"') < at('chmod -R go-rwx -- "$work"'),
  );
  assert.ok(
    at('chmod -R go-rwx -- "$work"') <
      at("outgoing-moover preparation complete"),
  );
  assert.ok(!/FORK_CHECKOUT|AIAB_CHECKOUT|sandbox up --build/.test(script));
});

test("the overlay replaces exactly the reviewed Entryway and fork values", () => {
  const overlay = readFileSync(
    join(realRoot, "tests/support/outgoing-moover.compose.yaml"),
    "utf8",
  );
  const base = parse(
    readFileSync(
      join(realRoot, "tests/atmosphere/stacks/hypercerts-entryway.yaml"),
      "utf8",
    ),
  );
  const parsed = parse(overlay.replace("!reset null", "null"));
  assert.deepEqual(Object.keys(parsed), ["services"]);
  assert.deepEqual(parsed.services.entryway, {
    environment: {
      PRIVATE_NETWORK_CLIENT_METADATA_URL:
        "https://moover.atmosbox.internal/oauth-client-metadata.json",
    },
  });
  assert.deepEqual(Object.keys(parsed.services["pds-moover"]).sort(), [
    "build",
    "environment",
    "image",
  ]);
  assert.equal(parsed.services["pds-moover"].build, null);
  assert.ok(overlay.includes("build: !reset null"));
  assert.deepEqual(parsed.services["pds-moover"].environment, {
    PUBLIC_HANDLE_RESOLVER_URL: "https://entryway.atmosbox.test",
    PUBLIC_PLC_DIRECTORY_URL: "https://plc.atmosbox.test",
    PUBLIC_SENTRY_DSN: "",
  });
  // Every overlaid key replaces an existing base key or adds a PUBLIC_ one.
  const baseEnv = base.services.entryway.environment;
  assert.ok("PRIVATE_NETWORK_CLIENT_METADATA_URL" in baseEnv);
  assert.ok(
    !("PUBLIC_HANDLE_RESOLVER_URL" in base.services["pds-moover"].environment),
  );
  assert.equal(
    parsed.services["pds-moover"].image,
    "${SANDBOX_PROJECT:?use a dedicated TECH-690 project}-fork-ui:local",
  );
});

test("the main variant never layers the control overlay or the variant flag", () => {
  const run = prepare();
  const calls = run.calls;
  run.cleanup();
  assert.equal(run.status, 0, run.stderr);
  assert.ok(!calls.includes("outgoing-moover-control.compose.yaml"));
  assert.ok(!calls.includes("--variant"));
});

test("--variant control layers the control overlay after the main one and inspects the control variant", (t) => {
  const run = prepare({ args: [project, revision, "--variant", "control"] });
  t.after(run.cleanup);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(phases(run.stdout), [
    "builder",
    "prepare",
    "up",
    "fork-build",
    "base-config",
    "overlay-config",
    "selected-images",
    "fixture-up",
    "idle-runner",
  ]);
  const lines = run.calls.split("\n");
  for (const marker of ["config --format json", "--force-recreate"]) {
    const [call] = lines.filter(
      (l) => l.includes(marker) && l.includes("outgoing-moover.compose.yaml"),
    );
    assert.ok(call.includes("outgoing-moover-control.compose.yaml"), marker);
    assert.ok(
      call.indexOf("outgoing-moover.compose.yaml") <
        call.indexOf("outgoing-moover-control.compose.yaml"),
      marker,
    );
  }
  const baseConfig = lines.find(
    (l) => l.includes("config --format json") && !l.includes("outgoing-moover"),
  );
  assert.ok(baseConfig);
  assert.ok(
    lines.some((l) => /^inspect .*--inspect .* --variant control$/.test(l)),
  );
  // Same local steps, same fork build as the main variant.
  assert.deepEqual(
    [...run.calls.matchAll(/^local\.sh (.+)$/gm)].map(([, step]) => step),
    ["prepare", "up"],
  );
});

test("only the exact --variant control form is accepted beyond two arguments", async (t) => {
  for (const args of [
    [project, revision, "--variant", "main"],
    [project, revision, "--variant", "other"],
    [project, revision, "--variant"],
    [project, revision, "control"],
    [project, revision, "--variant", "control", "extra"],
  ]) {
    await t.test(args.slice(2).join(" "), (u) => {
      const run = prepare({ args });
      u.after(run.cleanup);
      assert.equal(run.status, 2);
      assert.match(run.stderr, /expected PROJECT ENTRYWAY_SHA/);
      assert.ok(!/local\.sh|buildx build/.test(run.calls));
    });
  }
});

test("the control overlay replaces exactly the fork's two resolution settings with the gate's wrong origin", () => {
  const parsed = parse(controlOverlay);
  assert.deepEqual(Object.keys(parsed), ["services"]);
  assert.deepEqual(Object.keys(parsed.services), ["pds-moover"]);
  assert.deepEqual(Object.keys(parsed.services["pds-moover"]), ["environment"]);
  assert.deepEqual(parsed.services["pds-moover"].environment, {
    PUBLIC_HANDLE_RESOLVER_URL: controlWrongOrigin,
    PUBLIC_PLC_DIRECTORY_URL: controlWrongOrigin,
  });
  // Both keys are the ones the main overlay sets, so the control only replaces.
  const mainOverlay = parse(
    readFileSync(
      join(realRoot, "tests/support/outgoing-moover.compose.yaml"),
      "utf8",
    ).replace("!reset null", "null"),
  );
  for (const key of Object.keys(parsed.services["pds-moover"].environment))
    assert.ok(key in mainOverlay.services["pds-moover"].environment, key);
});

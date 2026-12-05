import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { hermeticDockerEnv } from "./helpers/hermetic-docker-env.mjs";

// Drives the real `tests/local.sh prepare` and `up` with docker, deno, git and
// python3 replaced by logging stubs, to pin which image each profile checks.
const root = resolve(import.meta.dirname, "../..");
const project = "hypercerts-entryway-stub";
const stagedTag = `${project}-late-cutover-pds:local`;
const record = JSON.parse(
  readFileSync(join(root, "tests/atmosphere/pds-release.json"), "utf8"),
);
const pin = readFileSync(join(root, "tests/atmosphere/PIN"), "utf8").trim();
const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();

function script(body) {
  return { content: `#!/bin/bash\n${body}`, mode: 0o755 };
}

function run(command, { staged, pds1Image, stageImageFails = false }) {
  const dir = mkdtempSync(join(tmpdir(), "pds-image-profile-"));
  const bin = join(dir, "bin");
  const sandbox = join(dir, "sandbox");
  const docker = join(dir, "docker.log");
  const python = join(dir, "python.log");
  mkdirSync(bin);
  for (const path of [".git", "state", "compose"]) {
    mkdirSync(join(sandbox, path), { recursive: true });
  }
  writeFileSync(
    join(sandbox, "state/manifest.json"),
    JSON.stringify({ project }),
  );
  writeFileSync(join(sandbox, "compose.yaml"), "services: {}\n");
  writeFileSync(
    join(sandbox, "compose/pds.yaml"),
    `services:\n  pds:\n    image: ${record.image}\n`,
  );
  const stubs = {
    docker: script(`printf '%s\\n' "$*" >> "$MOCK_DOCKER_LOG"
case "$*" in
  *'context inspect'*) echo unix:///run/user/1000/docker.sock ;;
  *'info --format'*) echo '["name=rootless"]' ;;
  *'image inspect '*"$STAGED_TAG"*)
    [[ "$STAGED" == 1 ]] || exit 1
    [[ "$*" == *'{{.Id}}'* ]] && echo sha256:staged || echo '[]' ;;
  *'image inspect '*'.RepoDigests'*) echo plc@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210 ;;
  *'image inspect '*) [[ "$*" == *'{{.Id}}'* ]] && echo sha256:recorded || echo '[]' ;;
  *' create '*) echo stub-container ;;
  *' cp '*) printf '{"dependencies":{"@atproto/pds":"0.6.0"}}' > "\${@: -1}" ;;
  *' inspect '*'-plc-1 '*) echo sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef ;;
  *' inspect '*'-pds1-1 '*) echo "$PDS1_IMAGE" ;;
  *' inspect '*) echo sha256:recorded ;;
esac
`),
    deno: script(`printf 'deno %s\\n' "$*" >> "$MOCK_DOCKER_LOG"\n`),
    python3: script(
      `printf '%s\\n' "$*" >> "$MOCK_PYTHON_LOG"\n[[ "$*" == *stage_image.py* && "$STAGE_IMAGE_FAILS" == 1 ]] && exit 1\nexit 0\n`,
    ),
    git: script(
      `[[ "$*" == *rev-parse* ]] && { echo ${pin}; exit 0; }\nexec "${realGit}" "$@"\n`,
    ),
  };
  for (const [name, { content, mode }] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), content, { mode });
  }
  const result = spawnSync("bash", [join(root, "tests/local.sh"), command], {
    encoding: "utf8",
    env: hermeticDockerEnv({
      PATH: `${bin}:${process.env.PATH}`,
      MOCK_DOCKER_LOG: docker,
      MOCK_PYTHON_LOG: python,
      STAGED_TAG: stagedTag,
      STAGED: staged ? "1" : "0",
      STAGE_IMAGE_FAILS: stageImageFails ? "1" : "0",
      PDS1_IMAGE: pds1Image ?? "sha256:recorded",
      ENTRYWAY_LATE_CUTOVER: staged ? "1" : "0",
      SANDBOX_PROJECT: project,
      SANDBOX_CHECKOUT: sandbox,
      ACCEPTANCE_REPORT_DIR: join(dir, "reports"),
    }),
  });
  const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const observed = { result, docker: read(docker), python: read(python) };
  rmSync(dir, { recursive: true, force: true });
  return observed;
}

const buildsStagedService = (calls) => /compose .* build pds1$/m.test(calls);
const looksUpStagedImage = (calls) =>
  calls.includes(`image inspect ${stagedTag}`);
// `up` reaches this build only after verify_pds_release_running has passed.
const passedRunningCheck = (calls) =>
  /compose .* build test browser$/m.test(calls);

test("prepare without the late-cutover flag exits 0 and builds no staged image", () => {
  const { result, docker, python } = run("prepare", { staged: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(buildsStagedService(docker), false);
  assert.equal(python.includes("stage_image.py"), false);
});

test("prepare with the late-cutover flag builds and checks the staged image", () => {
  const { result, docker, python } = run("prepare", { staged: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(buildsStagedService(docker), true);
  assert.match(python, /stage_image\.py/);
  assert.equal(
    run("prepare", { staged: true, stageImageFails: true }).result.status,
    1,
  );
});

test("up without the flag checks every PDS against the recorded image only", () => {
  const { docker } = run("up", { staged: false });
  assert.equal(looksUpStagedImage(docker), false);
  assert.equal(passedRunningCheck(docker), true);
});

test("up with the flag requires pds1 to run the staged image", () => {
  const ok = run("up", { staged: true, pds1Image: "sha256:staged" });
  assert.equal(looksUpStagedImage(ok.docker), true);
  assert.equal(passedRunningCheck(ok.docker), true);
  const recorded = run("up", { staged: true, pds1Image: "sha256:recorded" });
  assert.equal(passedRunningCheck(recorded.docker), false);
  assert.notEqual(recorded.result.status, 0);
});

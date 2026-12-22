import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { hermeticDockerEnv } from "./helpers/hermetic-docker-env.mjs";

// Drives the real `tests/local.sh prepare` and `up` with docker, aiab and
// python3 replaced by logging stubs, to pin that every PDS is checked against the one recorded image.
const root = resolve(import.meta.dirname, "../..");
const project = "hypercerts-entryway-stub";
const record = JSON.parse(
  readFileSync(join(root, "tests/atmosphere/pds-release.json"), "utf8"),
);

function script(body) {
  return { content: `#!/bin/bash\n${body}`, mode: 0o755 };
}

function run(command, { pds1Image, versionDrift = false }) {
  const dir = mkdtempSync(join(tmpdir(), "pds-image-profile-"));
  const bin = join(dir, "bin");
  const sandbox = join(dir, "sandbox");
  const docker = join(dir, "docker.log");
  mkdirSync(bin);
  for (const path of ["state", "compose"]) {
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
  *'image inspect '*'.RepoDigests'*) echo plc@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210 ;;
  *'image inspect '*) [[ "$*" == *'{{.Id}}'* ]] && echo sha256:recorded || echo '[]' ;;
  *' create '*) echo stub-container ;;
  *' cp stub-container:'*)
    version="${record.atprotoPdsVersion}"
    [[ "$VERSION_DRIFT" != 1 ]] || version=0.0.0
    printf '{"dependencies":{"@atproto/pds":"%s"}}' "$version" > "\${@: -1}" ;;
  *' cp '*) printf '{"dependencies":{"@atproto/pds":"%s"}}' "${record.atprotoPdsVersion}" > "\${@: -1}" ;;
  *' inspect '*'-plc-1 '*) echo sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef ;;
  *' inspect '*'-pds1-1 '*) echo "$PDS1_IMAGE" ;;
  *' inspect '*) echo sha256:recorded ;;
esac
`),
    aiab: script(`printf 'aiab %s\\n' "$*" >> "$MOCK_DOCKER_LOG"
[[ "$*" != *'access --json'* ]] || echo '{"network":{"httpsGatewayAddress":"127.0.0.1"}}'
`),
    python3: script(`exit 0\n`),
  };
  for (const [name, { content, mode }] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), content, { mode });
  }
  const result = spawnSync("bash", [join(root, "tests/local.sh"), command], {
    encoding: "utf8",
    env: hermeticDockerEnv({
      PATH: `${bin}:${process.env.PATH}`,
      AIAB_BIN: join(bin, "aiab"),
      MOCK_DOCKER_LOG: docker,
      VERSION_DRIFT: versionDrift ? "1" : "0",
      PDS1_IMAGE: pds1Image ?? "sha256:recorded",
      SANDBOX_PROJECT: project,
      SANDBOX_CHECKOUT: sandbox,
      ACCEPTANCE_REPORT_DIR: join(dir, "reports"),
    }),
  });
  const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const observed = { result, docker: read(docker) };
  rmSync(dir, { recursive: true, force: true });
  return observed;
}

// `up` reaches this build only after verify_pds_release_running has passed.
const passedRunningCheck = (calls) =>
  /compose .* build test browser$/m.test(calls);

test("prepare accepts the recorded image and refuses a drifted library version", () => {
  assert.equal(run("prepare", {}).result.status, 0);
  assert.equal(run("prepare", { versionDrift: true }).result.status, 1);
});

test("up requires every PDS to run the recorded image", () => {
  const ok = run("up", {});
  assert.equal(passedRunningCheck(ok.docker), true);
  const other = run("up", { pds1Image: "sha256:other" });
  assert.equal(passedRunningCheck(other.docker), false);
  assert.notEqual(other.result.status, 0);
});

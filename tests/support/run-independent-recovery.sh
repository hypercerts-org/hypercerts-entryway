#!/usr/bin/env bash
# Independent recovery and operator offline-recovery live AiaB acceptance drill
# (TECH-690 C). Allocates an isolated disposable sandbox project, never stops
# another worker's sandbox, and never places an operator offline private key in
# Entryway's runtime configuration, environment, or archived reports.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
source "$root/tests/support/rootless-docker.sh"

run_id="$(date -u +%Y%m%dt%H%M%Sz)-$$"
project="hypercerts-entryway-recovery-${run_id}"
[[ "$project" =~ ^hypercerts-entryway-[a-z0-9_-]+$ ]] || {
  echo "Invalid isolated project name: $project" >&2
  exit 2
}

sandbox="$root/tests/.runtime/${project}"
report_dir="${ACCEPTANCE_REPORT_DIR:-$root/tests/artifacts/${project}}"
drill_keys_dir="$sandbox/drill-keys"
override_file="$sandbox/recovery-override.yaml"
access_projection="$sandbox/independent-recovery-access.json"

# Fail closed before any mutation if a project with this name already exists.
existing=$(docker --context "$DOCKER_CONTEXT" ps --all --quiet --filter "label=com.docker.compose.project=$project")
if [[ -n "$existing" ]]; then
  echo "Refusing to reuse occupied Docker project $project" >&2
  exit 2
fi

mkdir -p "$report_dir"
report_dir=$(cd -- "$report_dir" && pwd)

export SANDBOX_PROJECT="$project"
export SANDBOX_CHECKOUT="$sandbox"
export ACCEPTANCE_REPORT_DIR="$report_dir"
export TEST_IMAGES=test
export DATABASE_BACKEND=sqlite
export DEPLOYMENT_MODE=single-node
unset ENTRYWAY_LATE_CUTOVER ENTRYWAY_TRANSFER_HISTORY ENTRYWAY_INCOMING_RESTART DATABASE_URL ENTRYWAY_PROFILE_NODE_COUNT

_resolved_aiab_bin=''
aiab_cmd() {
  if [[ -z "$_resolved_aiab_bin" ]]; then
    source "$root/tests/atmosphere/aiab-bin.sh"
    _resolved_aiab_bin=$(resolve_aiab_bin "$root") || return 1
  fi
  "$_resolved_aiab_bin" "$@"
}

compose_base() {
  docker --context "$DOCKER_CONTEXT" compose \
    --project-name "$project" \
    -f "$sandbox/compose.yaml" \
    -f "$root/tests/atmosphere/stacks/incoming-source-mail.yaml" \
    "$@"
}

compose_override() {
  docker --context "$DOCKER_CONTEXT" compose \
    --project-name "$project" \
    -f "$sandbox/compose.yaml" \
    -f "$root/tests/atmosphere/stacks/incoming-source-mail.yaml" \
    -f "$override_file" \
    "$@"
}

assert_manifest_owner() {
  [[ ! -L "$sandbox/compose.yaml" && -f "$sandbox/compose.yaml" ]] || {
    echo "Refusing missing or symlinked sandbox compose.yaml" >&2
    return 1
  }
  node --input-type=module - "$sandbox/state/manifest.json" "$project" <<'JS'
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
const [manifestPath, expected] = process.argv.slice(2);
const fd = openSync(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
let raw;
try {
  if (!fstatSync(fd).isFile()) {
    throw new Error("Expected regular sandbox manifest file");
  }
  raw = readFileSync(fd, "utf8");
} finally {
  closeSync(fd);
}
const manifest = JSON.parse(raw);
if (manifest.project !== expected) {
  throw new Error("Refusing to operate on an unowned sandbox project");
}
JS
}

wait_entryway_healthy() {
  local i
  for ((i = 0; i < 60; i += 1)); do
    if compose_override exec -T pds1 node --input-type=module -e '
      try {
        const res = await fetch("https://entryway.atmosbox.test/_health", { signal: AbortSignal.timeout(2000) });
        process.exit(res.ok ? 0 : 1);
      } catch {
        process.exit(1);
      }
    ' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "Timed out waiting for Entryway health check" >&2
  return 1
}

project_recovery_access() {
  local routes temporary
  routes=$(node --input-type=module - \
    "$root/tests/sandbox.json" \
    "$root/tests/atmosphere/stacks/hypercerts-entryway.definition.json" \
    "$root/tests/atmosphere/stacks/entryway-fixtures.definition.json" <<'JS'
import { readFileSync } from "node:fs";
const [manifest, entryway, fixtures] = process.argv
  .slice(2)
  .map((path) => JSON.parse(readFileSync(path, "utf8")));
const source = manifest.pds.filter((pds) => pds.id === "pds3");
if (source.length !== 1 || source[0].hostname !== new URL(source[0].url).hostname) {
  throw new Error("Invalid configured standalone PDS pds3");
}
function route(definition, id, service) {
  const matches = definition.routes.filter(
    (item) => item.id === id && [service].flat().includes(item.service),
  );
  if (matches.length !== 1 || !matches[0].host || matches[0].hostname) {
    throw new Error(`Invalid configured route: ${id}`);
  }
  return `https://${matches[0].host}.${manifest.domain}`;
}
console.log(
  [
    source[0].url,
    route(entryway, "entryway", "entryway-ingress"),
    route(entryway, "cluster1", "pds1"),
    route(entryway, "cluster2", "pds2"),
    manifest.plc,
    route(fixtures, "mailpit", "mail-capture"),
  ].join(" "),
);
JS
  )
  local -a origins
  read -r -a origins <<< "$routes"
  (
    cd "$sandbox" || exit 1
    aiab_cmd access --json > "$sandbox/access.json" || exit 1
  )
  node "$root/tests/atmosphere/validate-access.mjs" "$sandbox/access.json" "$project"
  temporary=$(mktemp "$sandbox/.independent-recovery-access.XXXXXX")
  if ! node "$root/tests/atmosphere/project-incoming-access.mjs" \
    "$sandbox/access.json" "$project" "${origins[@]}" > "$temporary"; then
    rm -f -- "$temporary"
    return 1
  fi
  mv -f -- "$temporary" "$access_projection"
}

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  # Always remove ephemeral private drill keys first; never leave private key
  # material on disk even when KEEP_FAILED_SANDBOX=1 is set.
  rm -rf -- "$drill_keys_dir"
  if [[ "$code" -ne 0 && "${KEEP_FAILED_SANDBOX:-0}" == 1 ]]; then
    echo "KEEP_FAILED_SANDBOX=1 set; retaining disposable sandbox $sandbox (project $project)" >&2
    exit "$code"
  fi
  if [[ ! -L "$sandbox/compose.yaml" && -f "$sandbox/compose.yaml" && ! -L "$sandbox/state/manifest.json" && -f "$sandbox/state/manifest.json" ]]; then
    if assert_manifest_owner 2>/dev/null; then
      compose_base --profile '*' down --volumes --remove-orphans >/dev/null 2>&1 || code=1
      local leftover
      leftover=$(docker --context "$DOCKER_CONTEXT" ps --all --quiet --filter "label=com.docker.compose.project=$project" 2>/dev/null || true)
      if [[ -n "$leftover" ]]; then
        echo "Containers of project $project survived teardown" >&2
        code=1
      fi
    fi
  fi
  if [[ "$code" -eq 0 || "${KEEP_FAILED_SANDBOX:-0}" != 1 ]]; then
    rm -rf -- "$sandbox"
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'independent-recovery project=%s status=preparing\n' "$project"
"$root/tests/local.sh" prepare 2>&1 | tee "$report_dir/prepare.log" | python3 "$root/scripts/ci-summary.py"
"$root/tests/local.sh" up 2>&1 | tee "$report_dir/up.log" | python3 "$root/scripts/ci-summary.py"
assert_manifest_owner

# Generate an ephemeral operator offline recovery keypair strictly inside the
# drill fixture directory (mode 0700). Only the public did:key is passed to
# Entryway via PLC_RECOVERY_KEY_DID; the private key is never mounted into
# Entryway or written to report artifacts.
mkdir -p "$drill_keys_dir"
chmod 0700 "$drill_keys_dir"
offline_did=$(compose_base run --rm --no-deps \
  --volume "$drill_keys_dir:/run/drill-keys" \
  test node --input-type=module -e '
    import { closeSync, constants, openSync, writeFileSync } from "node:fs";
    import { Secp256k1Keypair } from "@atproto/crypto";
    const keypair = await Secp256k1Keypair.create({ exportable: true });
    const hex = Buffer.from(await keypair.export()).toString("hex");
    const fd = openSync(
      "/run/drill-keys/offline-recovery.hex",
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(fd, `${hex}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
    process.stdout.write(`${keypair.did()}\n`);
  ' | tr -d '\r\n')

if [[ ! "$offline_did" =~ ^did:key:z[1-9A-HJ-NP-Za-km-z]+$ ]]; then
  echo "Invalid generated operator offline recovery public DID" >&2
  exit 1
fi

cat > "$override_file" <<YAML
services:
  entryway:
    environment:
      PLC_RECOVERY_KEY_DID: "${offline_did}"
YAML

compose_override up -d --no-deps --force-recreate --wait entryway \
  2>&1 | tee "$report_dir/entryway-configure-offline-did.log" | python3 "$root/scripts/ci-summary.py"
wait_entryway_healthy

entryway_id=$(compose_override ps --quiet entryway)
if [[ -z "$entryway_id" || "$entryway_id" == *$'\n'* ]]; then
  echo "Expected exactly one owned Entryway container" >&2
  exit 1
fi
entryway_project=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' "$entryway_id")
if [[ "$entryway_project" != "$project" ]]; then
  echo "Refusing foreign Entryway container" >&2
  exit 1
fi

# Verify Entryway received only the public PLC_RECOVERY_KEY_DID and zero private
# drill-key mounts, environment values, or raw offline private key hex.
# Runs inside the test container so non-root hosts on ENTRYWAY_DOCKER_CONTEXT=default
# can read the container-written 0o600 drill key without EACCES.
entryway_inspect=$(docker --context "$DOCKER_CONTEXT" inspect "$entryway_id")
printf '%s' "$entryway_inspect" | compose_base run --rm --no-deps -T \
  --volume "$drill_keys_dir:/run/drill-keys:ro" \
  test node --input-type=module -e '
    import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
    const [expectedDid] = process.argv.slice(1);
    const rawInspect = readFileSync(0, "utf8");
    const keyFd = openSync(
      "/run/drill-keys/offline-recovery.hex",
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    let offlineHex;
    try {
      if (!fstatSync(keyFd).isFile()) {
        throw new Error("Expected regular offline-recovery.hex file");
      }
      offlineHex = readFileSync(keyFd, "utf8").trim();
    } finally {
      closeSync(keyFd);
    }
    if (!/^[0-9a-f]{64}$/i.test(offlineHex)) {
      throw new Error("Invalid drill offline key format");
    }
    if (rawInspect.toLowerCase().includes(offlineHex.toLowerCase())) {
      throw new Error("Entryway container inspect output leaked offline private key hex");
    }
    const [container] = JSON.parse(rawInspect);
    const env = container?.Config?.Env ?? [];
    const mounts = container?.Mounts ?? [];
    if (!env.includes(`PLC_RECOVERY_KEY_DID=${expectedDid}`)) {
      throw new Error("Entryway container is missing public PLC_RECOVERY_KEY_DID");
    }
    for (const entry of env) {
      if (/offline-recovery|drill-keys/i.test(entry)) {
        throw new Error("Entryway environment must never reference drill key material");
      }
    }
    for (const mount of mounts) {
      const paths = `${mount?.Source ?? ""} ${mount?.Destination ?? ""}`;
      if (/drill-keys|offline-recovery/i.test(paths)) {
        throw new Error("Entryway container must never mount drill key material");
      }
    }
  ' "$offline_did"

project_recovery_access

run_phase() {
  local phase=$1
  printf 'independent-recovery phase=%s status=started\n' "$phase"
  compose_override run --rm --no-deps \
    --volume "$access_projection:/run/independent-recovery-access.json:ro" \
    --volume "$drill_keys_dir:/run/drill-keys" \
    --volume "$report_dir:/run/recovery-report:z" \
    -e INDEPENDENT_RECOVERY_LIVE=1 \
    -e "INDEPENDENT_RECOVERY_PHASE=$phase" \
    -e "INDEPENDENT_RECOVERY_PROJECT=$project" \
    -e INDEPENDENT_RECOVERY_ACCESS_PATH=/run/independent-recovery-access.json \
    -e INDEPENDENT_RECOVERY_STATE_DIR=/run/drill-keys \
    -e "PLC_RECOVERY_KEY_DID=$offline_did" \
    -e INDEPENDENT_RECOVERY_REPORT_PATH=/run/recovery-report/independent-recovery-report.json \
    test node --test tests/contracts/independent-recovery-live.test.mjs \
    2>&1 | tee "$report_dir/phase-${phase}.log" | python3 "$root/scripts/ci-summary.py"
  printf 'independent-recovery phase=%s status=passed\n' "$phase"
}

# Phase 1: Scenario 1 — recovery-key addition (public XRPC + genesis recoveryKey).
run_phase setup

# Stop only this owned sandbox's Entryway container for Scenarios 2a and 4a.
printf 'independent-recovery action=stop-entryway container=%s\n' "$entryway_id"
docker --context "$DOCKER_CONTEXT" stop --timeout 15 "$entryway_id" >/dev/null
running=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.Running}}' "$entryway_id")
if [[ "$running" != false ]]; then
  echo "Entryway container did not stop cleanly" >&2
  exit 1
fi

# Phase 2: Scenarios 2a (Entryway unavailable) and 4a (operator offline control).
run_phase entryway-stopped

# Restart this owned sandbox's Entryway container for Scenarios 2b, 3, and 4b.
printf 'independent-recovery action=start-entryway container=%s\n' "$entryway_id"
docker --context "$DOCKER_CONTEXT" start "$entryway_id" >/dev/null
running=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.Running}}' "$entryway_id")
if [[ "$running" != true ]]; then
  echo "Entryway container did not restart cleanly" >&2
  exit 1
fi
wait_entryway_healthy

# Phase 3: Scenarios 2b (hot-key rejection), 3 (Entryway refusing + superseding),
# and 4b (post-restart operator offline hot-key rejection).
run_phase after-restart

# Final verification inside the test container (avoids EACCES on non-root hosts
# using ENTRYWAY_DOCKER_CONTEXT=default) that the archived sanitized report
# exists, passes sanitizeRecoveryReport, contains no raw offline private key
# material, and records PASS for all 4 scenarios.
report_file="$report_dir/independent-recovery-report.json"
compose_override run --rm --no-deps -T \
  --volume "$drill_keys_dir:/run/drill-keys:ro" \
  --volume "$report_dir:/run/recovery-report:ro,z" \
  test node --input-type=module <<'JS'
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { sanitizeRecoveryReport } from "./tests/support/helpers/independent-recovery.mjs";
const readSafe = (path) => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Expected regular file: ${path}`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
};
const rawReport = readSafe("/run/recovery-report/independent-recovery-report.json");
const offlineHex = readSafe("/run/drill-keys/offline-recovery.hex").trim();
if (rawReport.toLowerCase().includes(offlineHex.toLowerCase())) {
  throw new Error("Sanitized recovery report leaked offline private key hex");
}
const parsed = JSON.parse(rawReport);
sanitizeRecoveryReport(parsed);
for (const scenario of ["scenario1", "scenario2", "scenario3", "scenario4"]) {
  if (parsed?.scenarios?.[scenario]?.status !== "PASS") {
    throw new Error(`Expected ${scenario} to report PASS`);
  }
}
JS

printf 'Independent recovery report: %s\n' "$report_file"
printf 'PASS independent recovery and operator offline-recovery acceptance (all 4 scenarios)\n'

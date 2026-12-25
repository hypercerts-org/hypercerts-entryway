#!/usr/bin/env bash
# Only this project's sandbox is controlled; application execution stays in containers.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# The managed restart profile owns a fresh project and report directory.
if [[ ${1:-} == managed-return-restart || ( ${1:-} == fresh-group && ${2:-} == _managed-return-restart-run ) ]]; then
  [[ "${ENTRYWAY_DOCKER_CONTEXT:-rootless}" == rootless ]] || { echo 'Managed return requires rootless Docker' >&2; exit 2; }
  unset SANDBOX_CHECKOUT SANDBOX_PROJECT ACCEPTANCE_REPORT_DIR KEEP_FAILED_SANDBOX MANAGED_RETURN_OWNER_MANIFEST MANAGED_RETURN_ALLOCATION_TOKEN DATABASE_URL ENTRYWAY_PROFILE_NODE_COUNT ENTRYWAY_LATE_CUTOVER ENTRYWAY_INCOMING_RESTART NODE_OPTIONS
fi
# This dedicated destructive scenario must not even create an inherited checkout
# or write to an inherited report directory before allocating its own group.
if [[ ${1:-} == incoming-before-signed-submit || ${1:-} == incoming-after-signed-publication || ${1:-} == incoming-stock || ( ${1:-} == fresh-group && ( ${2:-} == _incoming-before-signed-submit-run || ${2:-} == _incoming-after-signed-publication-run || ${2:-} == _incoming-stock-run ) ) ]]; then
  unset SANDBOX_CHECKOUT SANDBOX_PROJECT ACCEPTANCE_REPORT_DIR KEEP_FAILED_SANDBOX INCOMING_RESTART_CUTPOINT
fi
# The departure-facts group allocates its own project, checkout and report
# directory; nothing inherited may select them. The stock profile only.
if [[ ${1:-} == departure-facts || ${1:-} == departure-facts-release || ${1:-} == departure-facts-spare || ( ${1:-} == fresh-group && ${2:-} == _departure-facts-run ) ]]; then
  unset SANDBOX_CHECKOUT SANDBOX_PROJECT ACCEPTANCE_REPORT_DIR KEEP_FAILED_SANDBOX DEPARTURE_FACTS_OWNER_MANIFEST DEPARTURE_FACTS_ALLOCATION_TOKEN ENTRYWAY_LATE_CUTOVER ENTRYWAY_TRANSFER_HISTORY ENTRYWAY_INCOMING_RESTART DATABASE_URL ENTRYWAY_PROFILE_NODE_COUNT
fi
# Internal execution is permitted only through the private controller manifest.
if [[ ( ${1:-} == _incoming-before-signed-submit-run || ${1:-} == _incoming-after-signed-publication-run || ${1:-} == _incoming-stock-run ) && -z ${INCOMING_OWNER_MANIFEST:-} ]]; then
  echo 'Missing incoming controller ownership' >&2; exit 2
fi
if [[ ${1:-} == _departure-facts-run ]] && [[ -z ${DEPARTURE_FACTS_OWNER_MANIFEST:-} || -z ${DEPARTURE_FACTS_ALLOCATION_TOKEN:-} ]]; then
  echo 'Missing departure-facts allocation ownership' >&2; exit 2
fi
# The managed-return internal step and its prepare/up children need the exact
# launcher-created allocation; there is no direct or inherited entry.
if [[ ${1:-} == _managed-return-restart-run ]] && [[ -z ${MANAGED_RETURN_OWNER_MANIFEST:-} || -z ${MANAGED_RETURN_ALLOCATION_TOKEN:-} ]]; then
  echo 'Missing managed-return allocation ownership' >&2; exit 2
fi
if [[ -n ${MANAGED_RETURN_OWNER_MANIFEST:-} && ( ${1:-} == prepare || ${1:-} == up || ${1:-} == _managed-return-restart-run ) ]]; then
  node "$root/tests/support/managed-return-owner-guard.mjs" "$MANAGED_RETURN_OWNER_MANIFEST" "${SANDBOX_PROJECT:-}" "${SANDBOX_CHECKOUT:-}" || exit 75
fi
# Closing a held departure-facts run: everything derives from the owner
# directory and the guard accepts only an allocation this launcher made.
if [[ ${1:-} == departure-facts-release ]]; then
  [[ -n ${2:-} ]] || { echo 'usage: departure-facts-release <owner-directory>' >&2; exit 2; }
  release_owner=$2
  export SANDBOX_CHECKOUT="$release_owner/atmosphereinabox"
  export SANDBOX_PROJECT="hypercerts-entryway-$(basename "$release_owner" | sha256sum | cut -c1-32)"
  export ACCEPTANCE_REPORT_DIR="$root/tests/artifacts/$SANDBOX_PROJECT"
  export DEPARTURE_FACTS_OWNER_MANIFEST="$release_owner/owner.json"
  DEPARTURE_FACTS_ALLOCATION_TOKEN=$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).token))}catch{}' "$DEPARTURE_FACTS_OWNER_MANIFEST")
  export DEPARTURE_FACTS_ALLOCATION_TOKEN
  ENTRYWAY_GIT_BIN=$(command -v git || true)
  export ENTRYWAY_GIT_BIN
  node "$root/tests/support/departure-facts-owner-guard.mjs" "$root" "$DEPARTURE_FACTS_OWNER_MANIFEST" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "${ENTRYWAY_DOCKER_CONTEXT:-rootless}" || exit 75
fi
# The harness-only spare (decision 2026-12-06-b0-spare-head-rule): everything
# derives from the held run directory exactly as the release does. It never goes
# through fresh-group. The spare script runs the owner guard in admission mode
# (no head check) before the head rule, because spare.json does not exist yet.
if [[ ${1:-} == departure-facts-spare ]]; then
  [[ -n ${2:-} && -z ${3:-} ]] || { echo 'usage: departure-facts-spare <owner-directory>' >&2; exit 2; }
  spare_owner=$2
  [[ "$spare_owner" == "$root"/tests/.runtime/departure-facts-* && -f "$spare_owner/owner.json" && -d "$spare_owner/atmosphereinabox" ]] || { echo 'code=DEPARTURE_FACTS_SPARE_NOT_HELD' >&2; exit 1; }
  export SANDBOX_CHECKOUT="$spare_owner/atmosphereinabox"
  export SANDBOX_PROJECT="hypercerts-entryway-$(basename "$spare_owner" | sha256sum | cut -c1-32)"
  export ACCEPTANCE_REPORT_DIR="$root/tests/artifacts/$SANDBOX_PROJECT"
  export DEPARTURE_FACTS_OWNER_MANIFEST="$spare_owner/owner.json"
  DEPARTURE_FACTS_ALLOCATION_TOKEN=$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).token))}catch{}' "$DEPARTURE_FACTS_OWNER_MANIFEST")
  export DEPARTURE_FACTS_ALLOCATION_TOKEN
  ENTRYWAY_GIT_BIN=$(command -v git || true)
  export ENTRYWAY_GIT_BIN
fi
sandbox=${SANDBOX_CHECKOUT:-"$root/tests/.runtime/atmosphereinabox"}
project=${SANDBOX_PROJECT:-hypercerts-entryway}
artifacts=${ACCEPTANCE_REPORT_DIR:-"$root/tests/artifacts"}
export SANDBOX_CHECKOUT="$sandbox" SANDBOX_PROJECT="$project" ACCEPTANCE_REPORT_DIR="$artifacts"
[[ "$project" =~ ^hypercerts-entryway(-[a-z0-9_-]+)?$ ]] || { echo "Invalid Entryway project name" >&2; exit 2; }
command=${1:-help}
# Resolve once; the incoming owner guard executes this absolute path and never searches PATH.
ENTRYWAY_GIT_BIN=$(command -v git || true)
export ENTRYWAY_GIT_BIN
# Exit with the conventional status of the signal; the EXIT trap does the cleanup.
exit_on_signals() {
  trap 'exit 130' INT
  trap 'exit 143' TERM
}
# Reject invalid selectors before Docker or sandbox provisioning.
if [[ ${DATABASE_DOMAIN+x} ]]; then
  node "$root/tests/support/database-domains.mjs" --validate "$DATABASE_DOMAIN"
fi
if [[ ${1:-} == _incoming-before-signed-submit-run || ${1:-} == _incoming-after-signed-publication-run || ${1:-} == _incoming-stock-run || ( ${ENTRYWAY_INCOMING_RESTART:-0} == 1 && ( ${1:-} == prepare || ${1:-} == up || ${1:-} == registry-enroll ) ) ]]; then
  node "$root/tests/support/incoming-owner-guard.mjs" "$root" "${INCOMING_OWNER_MANIFEST:-}" "$project" "$sandbox" "${ENTRYWAY_DOCKER_CONTEXT:-rootless}" || exit 75
fi
if [[ -n ${DEPARTURE_FACTS_OWNER_MANIFEST:-} && ( ${1:-} == _departure-facts-run || ${1:-} == prepare || ${1:-} == up || ${1:-} == registry-enroll ) ]]; then
  node "$root/tests/support/departure-facts-owner-guard.mjs" "$root" "$DEPARTURE_FACTS_OWNER_MANIFEST" "$project" "$sandbox" "${ENTRYWAY_DOCKER_CONTEXT:-rootless}" || exit 75
fi
# Test images `up` builds. Database-only runs use `test`, so they do not depend
# on the browser image's Ubuntu package mirror.
read -r -a test_images <<< "${TEST_IMAGES:-test browser}"
(( ${#test_images[@]} > 0 )) || { echo 'TEST_IMAGES names no image' >&2; exit 2; }
for image in "${test_images[@]}"; do
  [[ "$image" == test || "$image" == browser ]] || { echo "Unknown test image: $image" >&2; exit 2; }
done
mkdir -p "$sandbox"
cd "$sandbox"
sandbox=$PWD
export SANDBOX_CHECKOUT="$sandbox"
mkdir -p "$artifacts"
# Phase identity comes from the controller, never from a command or request body.
case "$command" in
  fresh|departure-facts|_departure-facts-run|departure-facts-release|departure-facts-spare|incoming-before-signed-submit|incoming-after-signed-publication|incoming-stock|_incoming-before-signed-submit-run|_incoming-after-signed-publication-run|_incoming-stock-run|transfer-history|_transfer-history-run|managed-return-restart|_managed-return-restart-run|fresh-group|prepare|up|snapshot-capture|snapshot-restore|managed-create-barrier|_incoming-late-cutover-run|_public-return-roundtrip-run|contracts|database-contracts|database-dialects|registry-bootstrap|registry-operator|registry-skew|resilience-profiles|database-profile|browser|incoming-late-cutover|public-return-roundtrip|incoming-public-mechanisms|spaces-qualification|spaces-upgrade-drill|_spaces-upgrade-drill-run|incoming-public-journey|incoming-public-shapes|incoming-public-failures|incoming-two-node|cross-entry-incoming-first|cross-entry-managed-first|account-lifecycle-two-node|rolling-restart-two-node|incoming-goat-journey|incoming-moover-journey|incoming-arrival-live|migration|migration-empty|migration-resume|resilience|reverify|interop-profile|interop-acceptance|plc-recovery|process-crash|managed-recovery|authority-drills|all|down|status|help|registry-enroll|_incoming-mode-change-run|_incoming-staged-drain-run|registry-stock-check|registry-placement|registry-mode-change|registry-rotation|registry-placement-two-node|registry-drain|registry-drain-cancel|registry-existing-pds|incoming-mode-change|incoming-staged-drain) ;;
  *) echo 'code=UNKNOWN_PHASE'; exit 2 ;;
esac
printf 'phase=%s status=started\n' "$command"
trap 'result=$?; printf "phase=%s status=finished exit=%s\n" "$command" "$result"' EXIT
source "$root/tests/support/rootless-docker.sh"
_resolved_aiab_bin=''
aiab_cmd() {
  if [[ -z "$_resolved_aiab_bin" ]]; then
    source "$root/tests/atmosphere/aiab-bin.sh"
    _resolved_aiab_bin=$(resolve_aiab_bin "$root") || return 1
  fi
  "$_resolved_aiab_bin" "$@"
}
compose() { docker --context "$DOCKER_CONTEXT" compose --project-name "$project" -f "$sandbox/compose.yaml" -f "$root/tests/atmosphere/stacks/incoming-source-mail.yaml" "$@"; }
# The moover service sits behind a compose profile, and `down` without that
# profile leaves it running while still exiting 0.
remove_moover() { compose --profile moover rm --stop --force pds-moover; }
# Scoped by compose project label, so no other project is ever considered.
assert_project_empty() {
  local leftover
  leftover=$(docker --context "$DOCKER_CONTEXT" ps --all --quiet --filter "label=com.docker.compose.project=$1") || return 1
  [[ -z "$leftover" ]] || { echo "Containers of project $1 survived teardown" >&2; return 1; }
}
guard_incoming_owner() {
  node "$run_guard_root/tests/support/incoming-owner-guard.mjs" "$run_guard_root" "$INCOMING_OWNER_MANIFEST" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "$DOCKER_CONTEXT" "${1:-}" || return 75
}
guard_departure_owner() {
  node "$run_guard_root/tests/support/departure-facts-owner-guard.mjs" "$run_guard_root" "$DEPARTURE_FACTS_OWNER_MANIFEST" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "$DOCKER_CONTEXT" "${1:-}" || return 75
}
# Helper containers of the snapshot tooling carry the run's allocation token;
# a survivor is removed by that label alone and still fails the run. Returns 0
# when none existed, 1 when every leak was removed, 2 when a helper survives
# (or cannot be listed), in which case the run directory must be kept.
sweep_departure_helpers() {
  local left id remaining label
  label="label=com.hypercerts.entryway.departure-facts-helper=$DEPARTURE_FACTS_ALLOCATION_TOKEN"
  left=$(docker --context "$DOCKER_CONTEXT" ps --all --quiet --filter "$label") || return 2
  [[ -n "$left" ]] || { echo 'departure-helpers=absent'; return 0; }
  for id in $left; do
    docker --context "$DOCKER_CONTEXT" rm --force "$id" || true
  done
  remaining=$(docker --context "$DOCKER_CONTEXT" ps --all --quiet --filter "$label") || return 2
  [[ -z "$remaining" ]] || return 2
  return 1
}
guard_incoming_compose() {
  node "$run_guard_root/tests/support/incoming-compose-guard.mjs" "$DOCKER_CONTEXT" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "$run_guard_root" || return 75
}
run_guard_root="$root"
guard_project() {
  node --input-type=module - "$sandbox/state/manifest.json" "$project" <<'JS'
import { readFileSync } from 'node:fs'
const [path, expected] = process.argv.slice(2)
const manifest = JSON.parse(readFileSync(path, 'utf8'))
if (manifest.project !== expected) throw new Error('Sandbox project differs from selected Entryway project; refusing lifecycle operation')
JS
}
require_state() {
  test -f state/manifest.json && test -f compose.yaml || { echo 'Run ./tests/local.sh prepare first' >&2; exit 2; }
  guard_project
}
# Reference PDS drift checks: the pulled images and the running containers are
# compared with the record (install.py has already put the recorded image into
# the stack files); the pure rules live in tests/atmosphere/pds-release.mjs.
pds_release_record="$root/tests/atmosphere/pds-release.json"
pds_release() { node "$root/tests/atmosphere/pds-release.mjs" "$1" "$pds_release_record" "${@:2}"; }
pds_release_hosts() {
  local hosts=(pds1 pds2 pds3)
  [[ "${ENTRYWAY_TRANSFER_HISTORY:-0}" == 1 ]] && hosts+=(pds-history-c)
  printf '%s\n' "${hosts[@]}"
}
# The image the sandbox pulls anyway must carry the recorded @atproto/pds.
verify_pds_release_image() {
  local image scratch container copied result
  image=$(node -p 'require(process.argv[1]).image' "$pds_release_record") || return 1
  docker --context "$DOCKER_CONTEXT" image inspect "$image" > /dev/null 2>&1 || docker --context "$DOCKER_CONTEXT" pull --quiet "$image" > /dev/null || return 1
  scratch=$(mktemp -d) || return 1
  container=$(docker --context "$DOCKER_CONTEXT" create "$image" true) || { rm -rf "$scratch"; return 1; }
  copied=0
  docker --context "$DOCKER_CONTEXT" cp "$container:/app/package.json" "$scratch/package.json" > /dev/null || copied=1
  docker --context "$DOCKER_CONTEXT" rm "$container" > /dev/null || copied=1
  result=1
  [[ $copied == 0 ]] && { pds_release image-version "$scratch/package.json" && result=0; }
  rm -rf "$scratch"
  return $result
}
# Every PDS container resolves to the recorded image and reports the recorded library version.
verify_pds_release_running() {
  local image image_id host scratch result=0 pairs=()
  image=$(node -p 'require(process.argv[1]).image' "$pds_release_record") || return 1
  image_id=$(docker --context "$DOCKER_CONTEXT" image inspect "$image" --format '{{.Id}}') || return 1
  scratch=$(mktemp -d) || return 1
  while IFS= read -r host; do
    pds_release container "$host" "$(docker --context "$DOCKER_CONTEXT" inspect "${project}-${host}-1" --format '{{.Image}}')" "$image_id" || result=1
    # _health.version is the image wrapper's distribution string, so read the library from each container.
    docker --context "$DOCKER_CONTEXT" cp "${project}-${host}-1:/app/package.json" "$scratch/$host.json" > /dev/null || result=1
    pairs+=("$host=$scratch/$host.json")
  done < <(pds_release_hosts)
  [[ $result == 0 ]] && { pds_release same-version "${pairs[@]}" || result=1; }
  rm -rf "$scratch"
  return $result
}
# AiaB runs the PLC image unpinned (:latest), so record what the running container resolved to.
record_sandbox_plc_image() {
  local container image_id repo_digest line
  container="${project}-plc-1"
  image_id=$(docker --context "$DOCKER_CONTEXT" inspect "$container" --format '{{.Image}}') || return 1
  [[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "Unexpected PLC image ID for $container" >&2; return 1; }
  repo_digest=$(docker --context "$DOCKER_CONTEXT" image inspect "$image_id" --format '{{join .RepoDigests ","}}') || return 1
  line="sandbox-plc-image project=$project container=$container image-id=$image_id repo-digests=${repo_digest:-none}"
  mkdir -p "$artifacts"
  printf '%s\n' "$line" | tee "$artifacts/sandbox-plc-image.txt"
}
prepare_incoming_access() {
  local routes temporary
  routes=$(node --input-type=module - "$root/tests/sandbox.json" "$root/tests/atmosphere/stacks/hypercerts-entryway.definition.json" "$root/tests/atmosphere/stacks/entryway-fixtures.definition.json" <<'JS'
import { readFileSync } from 'node:fs'
const [manifest, entryway, fixtures] = process.argv.slice(2).map(path => JSON.parse(readFileSync(path, 'utf8')))
const source = manifest.pds.filter(pds => pds.id === 'pds3')
if (source.length !== 1 || source[0].hostname !== new URL(source[0].url).hostname) throw new Error('Invalid configured standalone PDS')
function route(definition, id, service) {
  const matches = definition.routes.filter(item => item.id === id && [service].flat().includes(item.service))
  if (matches.length !== 1 || !matches[0].host || matches[0].hostname) throw new Error('Invalid configured route')
  return `https://${matches[0].host}.${manifest.domain}`
}
console.log([source[0].url, route(entryway, 'entryway', 'entryway-ingress'), route(entryway, 'cluster1', 'pds1'), route(entryway, 'cluster2', 'pds2'), manifest.plc, route(fixtures, 'mailpit', 'mail-capture')].join(' '))
JS
  ) || return
  local -a origins
  read -r -a origins <<< "$routes"
  aiab_cmd access --json > "$sandbox/access.json"
  node "$root/tests/atmosphere/validate-access.mjs" "$sandbox/access.json" "$project"
  temporary=$(mktemp "$sandbox/.incoming-access.XXXXXX")
  if ! node "$root/tests/atmosphere/project-incoming-access.mjs" "$sandbox/access.json" "$project" "${origins[@]}" > "$temporary"; then
    rm -f -- "$temporary"
    return 1
  fi
  mv -f -- "$temporary" "$sandbox/incoming-access.json"
}
browser() {
  local -a options=()
  local candidate gallery status
  if [[ -n ${VISUAL_GALLERY_RUN_ID:-} ]]; then
    [[ "$VISUAL_GALLERY_RUN_ID" =~ ^[a-zA-Z0-9._-]+$ ]] || { echo 'Invalid visual gallery run ID' >&2; return 2; }
    status=$(git -C "$root" status --porcelain) || return
    [[ -z "$status" ]] || { echo 'Visual gallery requires a clean worktree' >&2; return 2; }
    candidate=$(git -C "$root" rev-parse HEAD) || return
    gallery="$artifacts/visual-gallery"
    mkdir -- "$gallery" || return
    options=(-e VISUAL_GALLERY_DIR=/app/artifacts/visual-gallery -e "VISUAL_GALLERY_CANDIDATE_ID=$candidate" -e "VISUAL_GALLERY_RUN_ID=$VISUAL_GALLERY_RUN_ID")
  fi
  if [[ -n ${BROWSER_GROUP:-} ]]; then
    options+=(-e "BROWSER_GROUP=$BROWSER_GROUP")
  fi
  if [[ -n ${PLAYWRIGHT_WORKERS:-} ]]; then
    options+=(-e "PLAYWRIGHT_WORKERS=$PLAYWRIGHT_WORKERS")
  fi
  compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json "${options[@]}" browser npx --no-install playwright test --config tests/playwright.config.mjs "$@" || return
  if [[ -n ${VISUAL_GALLERY_RUN_ID:-} ]]; then
    node "$root/tests/browser/support/visual-gallery.mjs" "$gallery" "$candidate" "$VISUAL_GALLERY_RUN_ID"
  fi
}
external_browser() { local phase=$1; compose run --rm --no-deps -e "EXTERNAL_PHASE=$phase" browser npx --no-install playwright test --config tests/external.playwright.config.mjs 2>&1 | tee "$artifacts/external-browser-$phase.log" | python3 "$root/scripts/ci-summary.py"; }
registry_admin() { compose run --rm --no-deps test node tests/support/registry-admin.mjs "$@"; }
# The one Entryway container's start time, to prove a restart happened.
entryway_started() {
  local id
  id=$(compose ps --quiet entryway) || return 1
  [[ -n "$id" && "$id" != *$'\n'* ]] || { echo 'Expected exactly one Entryway container' >&2; return 1; }
  docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "$id"
}
restart_entryway_observed() {
  local started restarted
  started=$(entryway_started) || return 1
  compose restart entryway
  compose up -d --wait entryway
  restarted=$(entryway_started) || return 1
  [[ -n "$started" && -n "$restarted" && "$restarted" != "$started" ]] || { echo 'code=RESTART_NOT_OBSERVED' >&2; return 1; }
  echo 'entryway-restart=observed'
}
# Readiness of the one Entryway container, asked explicitly (the health wait of
# `up --wait` is not the same statement), without printing the body.
assert_entryway_ready() {
  compose exec -T entryway node -e 'fetch("http://localhost:3000/_readyz",{signal:AbortSignal.timeout(10000)}).then((r)=>{console.log("readyz="+r.status);process.exit(r.status===200?0:1)}).catch(()=>{console.log("readyz=unreachable");process.exit(1)})'
}
migration_command() { compose exec -T entryway node tests/support/external-migration.mjs "$@"; }
# Test operators promote the host through the registry successor flow.
promote_staged_incoming_host() {
  if [[ "${ENTRYWAY_INCOMING_RESTART:-0}" == 1 ]]; then
    guard_incoming_owner state || return 75
    guard_incoming_compose || return 75
  fi
  registry_admin stage pds1 mode staged
  if [[ "${ENTRYWAY_INCOMING_RESTART:-0}" == 1 ]]; then
    guard_incoming_owner state || return 75
    guard_incoming_compose || return 75
  fi
  compose restart pds1
  if [[ "${ENTRYWAY_INCOMING_RESTART:-0}" == 1 ]]; then
    guard_incoming_owner state || return 75
    guard_incoming_compose || return 75
  fi
  compose up -d --wait pds1
  if [[ "${ENTRYWAY_INCOMING_RESTART:-0}" == 1 ]]; then
    guard_incoming_owner state || return 75
    guard_incoming_compose || return 75
  fi
  registry_admin promote pds1 --mode-declared
  registry_admin wait-healthy pds1
  registry_admin show pds1 activeRevision=2 staged=true lifecycle=enabled candidate=none
}
# Restarts every Entryway node and proves each one started again.
restart_entryway_nodes() {
  local node i after
  local -a nodes=(entryway) ids=() starts=()
  [[ "${ENTRYWAY_PROFILE_NODE_COUNT:-1}" != 2 ]] || nodes+=(entryway-replica)
  for node in "${nodes[@]}"; do
    ids+=("$(compose ps --quiet "$node")")
    [[ -n "${ids[-1]}" && "${ids[-1]}" != *$'\n'* ]] || { echo "Expected exactly one $node container" >&2; return 1; }
    starts+=("$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "${ids[-1]}")")
  done
  compose restart "${nodes[@]}" && compose up -d --wait "${nodes[@]}" || return
  for i in "${!ids[@]}"; do
    after=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "${ids[i]}") || return 1
    [[ -n "${starts[i]}" && "$after" != "${starts[i]}" ]] || { echo 'code=RESTART_NOT_OBSERVED' >&2; return 1; }
  done
  echo "entryway-restart=observed nodes=${#nodes[@]}"
}
wait_profile_ingress_ready() {
  [[ -n "${ENTRYWAY_PROFILE_NODE_COUNT:-}" ]] || return 0
  compose exec -T profile-ingress node --input-type=module -e '
const deadline = Date.now() + 15000;
for (;;) {
  try {
    const res = await fetch("http://localhost:3000/__profile/nodes", { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const body = await res.json();
      if (Array.isArray(body.nodes) && body.nodes.length > 0 && body.nodes.every((n) => n.ready === true)) {
        process.exit(0);
      }
    }
  } catch {}
  if (Date.now() >= deadline) {
    console.error("profile-ingress did not observe ready nodes in time");
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 250));
}
'
}
# These targets retire or cancel for good: only the project fresh-group created
# for this run, which the run's ownership record names with its token. The
# record is opened once without following links and checked on that descriptor.
require_fresh_project() {
  node -e '
const fs = require("node:fs"), path = require("node:path");
const [manifest, project, checkout, runtime] = process.argv.slice(1);
const fd = fs.openSync(manifest, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
const stat = fs.fstatSync(fd);
const owner = JSON.parse(fs.readFileSync(fd, "utf8"));
const dir = path.dirname(manifest);
if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()
  || path.dirname(dir) !== runtime || !path.basename(dir).startsWith("hypercerts-entryway-e2e.")
  || !project.startsWith("hypercerts-entryway-group-") || checkout !== path.join(dir, "atmosphereinabox")
  || owner.project !== project || owner.checkout !== checkout
  || !owner.token || owner.token !== process.env.REGISTRY_DRAIN_TOKEN) process.exit(1)
' "${REGISTRY_DRAIN_OWNER:-/nonexistent}" "$project" "$sandbox" "$root/tests/.runtime" 2> /dev/null \
    || { echo "$command retires or cancels for good; run ./tests/local.sh fresh-group $command" >&2; exit 2; }
}
# One browser run of a drain phase; the specs read and write only $drain_state.
drain_phase() {
  printf 'drain-phase=%s status=started\n' "$1"
  compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" --volume "$drain_state:/run/registry-drain" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e REGISTRY_DRAIN=1 -e "REGISTRY_DRAIN_PHASE=$1" -e REGISTRY_DRAIN_STATE=/run/registry-drain browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/registry-drain-$1.log" | python3 "$root/scripts/ci-summary.py"
}
case "$command" in
  departure-facts)
    # Departure facts (plan 013a): one build, one capture, one in-place restore
    # of the stopped project, then three parallel probe legs.
    exec "$root/tests/local.sh" fresh-group _departure-facts-run
    ;;
  _departure-facts-run)
    require_state
    guard_departure_owner state || exit 75
    # The build and the legs mount the access projection. The spare reuses this
    # allocation's checkout, so the file written here is the one it finds.
    prepare_incoming_access
    # exec: a signal sent to this step's process group reaches the runner itself,
    # which stops its legs before this step ends.
    exec bash "$root/tests/support/run-departure-facts.sh"
    ;;
  departure-facts-spare)
    # The one harness-only spare of a held bundle, in restore or capture mode
    # (DEPARTURE_FACTS_SPARE_MODE); the logic is in the script.
    exec bash "$root/tests/support/departure-facts-spare.sh"
    ;;
  departure-facts-release)
    # Closes a root-cause pass: scoped teardown, then the bundle is destroyed
    # and its absence verified.
    if [[ -f "$SANDBOX_CHECKOUT/compose.yaml" ]]; then
      guard_departure_owner state || exit 75
      compose --profile '*' down --volumes --remove-orphans && assert_project_empty "$project" || { echo "Scoped cleanup failed; preserved $release_owner" >&2; exit 1; }
    fi
    sweep_status=0
    sweep_departure_helpers || sweep_status=$?
    (( sweep_status != 2 )) || { echo "A helper container survived; preserved $release_owner" >&2; exit 1; }
    (( sweep_status == 0 )) || { echo "A helper container leaked and was removed; preserved $release_owner" >&2; exit 1; }
    for tag in "$project:local" "$project-browser:local" "$project-pds-moover:local" "$project-entryway-browser-client:latest" "$project-entryway-oauth-web-app:latest"; do
      existing=$(docker --context "$DOCKER_CONTEXT" image ls -q --filter "reference=$tag") || { echo "Image query failed: $tag; preserved $release_owner" >&2; exit 1; }
      if [[ -n "$existing" ]]; then docker --context "$DOCKER_CONTEXT" image rm "$tag" || { echo "Image tag could not be removed: $tag; preserved $release_owner" >&2; exit 1; }; fi
      existing=$(docker --context "$DOCKER_CONTEXT" image ls -q --filter "reference=$tag") || { echo "Image query failed: $tag; preserved $release_owner" >&2; exit 1; }
      [[ -z "$existing" ]] || { echo "Image tag survived cleanup: $tag; preserved $release_owner" >&2; exit 1; }
    done
    for resource in volume network; do
      existing=$(docker --context "$DOCKER_CONTEXT" "$resource" ls -q --filter "label=com.docker.compose.project=$project") || { echo "Project $resource query failed; preserved $release_owner" >&2; exit 1; }
      [[ -z "$existing" ]] || { echo "Project $resource survived cleanup; preserved $release_owner" >&2; exit 1; }
    done
    rm -rf -- "$release_owner"
    [[ ! -e "$release_owner" ]] || { echo 'Bundle survived release' >&2; exit 1; }
    echo 'bundle=absent'
    ;;
  transfer-history)
    export ENTRYWAY_TRANSFER_HISTORY=1
    exec "$root/tests/local.sh" fresh-group _transfer-history-run
    ;;
  managed-return-restart)
    export ENTRYWAY_TRANSFER_HISTORY=1 DATABASE_BACKEND=sqlite DEPLOYMENT_MODE=single-node
    exec "$root/tests/local.sh" fresh-group _managed-return-restart-run
    ;;
  _managed-return-restart-run)
    require_state
    [[ -n "${MANAGED_RETURN_OWNER_MANIFEST:-}" ]] || { echo 'Missing managed-return project ownership' >&2; exit 2; }
    node "$root/tests/support/managed-return-owner-guard.mjs" "$MANAGED_RETURN_OWNER_MANIFEST" "$project" "$sandbox"
    bash "$root/tests/support/run-managed-return-restart.sh"
    ;;
  _transfer-history-run)
    require_state
    run="$(date +%s)-$$"
    image=$(docker --context "$DOCKER_CONTEXT" inspect "${project}-pds1-1" --format '{{.Image}}')
    for host in pds2 pds-history-c; do
      [[ "$(docker --context "$DOCKER_CONTEXT" inspect "${project}-${host}-1" --format '{{.Image}}')" == "$image" ]] || { echo 'Managed PDS image mismatch' >&2; exit 1; }
    done
    printf 'managed-pds-image=%s hosts=3\n' "$image"
    entry_image=$(docker --context "$DOCKER_CONTEXT" inspect "${project}-entryway-1" --format '{{.Image}}')
    browser_image=$(docker --context "$DOCKER_CONTEXT" image inspect "$project-browser:local" --format '{{.Id}}')
    for path in tests/browser/transfer-history.spec.mjs tests/playwright.config.mjs; do
      expected=$(sha256sum "$root/$path" | cut -d' ' -f1)
      actual=$(docker --context "$DOCKER_CONTEXT" run --rm --entrypoint sha256sum "$project-browser:local" "/app/$path" | cut -d' ' -f1)
      [[ "$expected" == "$actual" ]] || { echo "Image source mismatch: $path" >&2; exit 1; }
      printf 'source-image-sha256 path=%s sha256=%s image=%s\n' "$path" "$actual" "$browser_image"
    done
    # Entryway runs the repository image; the managed PDSes run the AiaB image and carry
    # only the mounted launcher, so each is checked against the file it actually has.
    for pair in entryway:tests/support/configure.mjs:/app/tests/support/configure.mjs pds1:tests/support/start-pds.mjs:/app/services/pds/start-pds.mjs pds2:tests/support/start-pds.mjs:/app/services/pds/start-pds.mjs pds-history-c:tests/support/start-pds.mjs:/app/services/pds/start-pds.mjs; do
      IFS=: read -r host path container_path <<< "$pair"
      expected=$(sha256sum "$root/$path" | cut -d' ' -f1)
      actual=$(docker --context "$DOCKER_CONTEXT" exec "${project}-${host}-1" sha256sum "$container_path" | cut -d' ' -f1)
      [[ "$expected" == "$actual" ]] || { echo "Container source mismatch: $host $path" >&2; exit 1; }
      printf 'source-container-sha256 host=%s path=%s sha256=%s\n' "$host" "$path" "$actual"
    done
    printf 'entryway-image=%s\n' "$entry_image"
    sha256sum "$root/tests/local.sh" "$root/tests/atmosphere/install.py"
    compose run --rm --no-deps -e TRANSFER_HISTORY_PHASE=before -e "TRANSFER_HISTORY_RUN=$run" -e TRANSFER_HISTORY=1 browser npx --no-install playwright test --config tests/playwright.config.mjs
    id=$(compose ps --quiet entryway)
    [[ -n "$id" && "$id" != *$'\n'* ]] || exit 1
    before=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.Image}} {{.State.StartedAt}}' "$id")
    compose restart entryway
    [[ "$(compose ps --quiet entryway)" == "$id" ]] || { echo 'code=CONTAINER_RECREATED' >&2; exit 1; }
    after=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.Image}} {{.State.StartedAt}}' "$id")
    [[ "${before%% *}" == "${after%% *}" && "${before#* }" != "${after#* }" ]] || { echo 'code=RESTART_NOT_OBSERVED' >&2; exit 1; }
    for attempt in {1..60}; do
      [[ "$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.Health.Status}}' "$id")" == healthy ]] && break
      sleep 2
    done
    [[ "$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.Health.Status}}' "$id")" == healthy ]] || { echo 'code=RESTART_NOT_READY' >&2; exit 1; }
    echo 'entryway-restart=same-container-same-image'
    compose run --rm --no-deps -e TRANSFER_HISTORY_PHASE=after -e "TRANSFER_HISTORY_RUN=$run" -e TRANSFER_HISTORY=1 browser npx --no-install playwright test --config tests/playwright.config.mjs
    compose exec -T -e "TRANSFER_HISTORY_RUN=$run" entryway node --input-type=module - <<'JS'
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const db = new Database('/data/account-authority.sqlite', { readonly: true, fileMustExist: true });
const get = db.prepare('SELECT value FROM key_value_state WHERE namespace = ? AND key = ?');
for (const shape of ['empty', 'populated', 'retained-host-return']) {
  const saved = JSON.parse(readFileSync(`/app/artifacts/transfer-history-${process.env.TRANSFER_HISTORY_RUN}-${shape}.json`, 'utf8'));
  const histories = saved.operations.map(operation => {
    const row = get.get('migration:history', operation.id);
    assert.ok(row);
    const history = JSON.parse(row.value);
    for (const field of ['id', 'did', 'phase', 'sourcePdsId', 'targetPdsId']) assert.equal(history[field], operation[field]);
    assert.equal(history.phase, 'complete');
    return history;
  });
  if (shape === 'retained-host-return') {
    const [outbound, returned] = histories;
    const { originalRepo, sourceRepo, audit } = saved.retainedReturn;
    const head = audit.at(-1);
    assert.deepEqual(outbound.retainedSource, { activated: false, repoCommit: originalRepo.repoCommit });
    assert.equal(outbound.sourceSigningKey, originalRepo.signingKey);
    const returnKemKey = head.operation.verificationMethods.atproto_kem;
    assert.match(returnKemKey, /^did:key:/);
    // D3: the return names the destination's (host A's) own key, never host
    // B's. audit.at(-2) is B's head before the return; B reserved a key for the
    // outbound move, so the inequality is not vacuous. A's genesis names no
    // #atproto_kem until Entryway publishes managed KEM keys (TECH-995).
    const sourceKemKey = audit.at(-2).operation.verificationMethods.atproto_kem;
    assert.match(sourceKemKey, /^did:key:/);
    assert.notEqual(returnKemKey, sourceKemKey);
    assert.deepEqual(returned.returnIntent, {
      kemKey: returnKemKey,
      priorOperationId: outbound.id,
      targetPdsId: outbound.sourcePdsId,
      targetPdsUrl: outbound.sourcePdsUrl,
      targetPdsDid: outbound.sourcePdsDid,
      targetPdsRevision: outbound.sourcePdsRevision,
      ...originalRepo,
    });
    assert.deepEqual(returned.retainedSource, { activated: false, repoCommit: sourceRepo.repoCommit });
    assert.equal(returned.sourceSigningKey, sourceRepo.signingKey);
    assert.equal(returned.retainedPublicationCid, head.cid);
    assert.equal(returned.plcOpCid, head.cid);
    assert.deepEqual(returned.plcOp, head.operation);
    const placement = db.prepare('SELECT pds_id, status FROM accounts WHERE did = ?').get(saved.did);
    assert.deepEqual(placement, { pds_id: returned.targetPdsId, status: 'active' });
    assert.equal(db.prepare('SELECT 1 FROM active_did_transfers WHERE did = ?').get(saved.did), undefined);
    const { observation } = JSON.parse(db.prepare('SELECT value FROM migration_custody_inventory WHERE did = ?').get(saved.did).value);
    assert.equal(observation.headCid, head.cid);
    assert.deepEqual(observation.chain, audit.map(({ cid }) => cid));
    assert.deepEqual(observation.nullified, []);
    const events = db.prepare('SELECT operation_id, provenance FROM custody_history WHERE did = ? AND cid = ? AND kind = ? AND supporting_observation_id = ?').all(saved.did, head.cid, 'observed', observation.eventId);
    assert.ok(returned.authorityOperationId);
    assert.deepEqual(events, [{ operation_id: returned.authorityOperationId, provenance: 'directory-observed-publication' }]);
    console.log('transfer-history retained-source-and-return-custody=verified');
  }
  console.log(`transfer-history shape=${shape} persisted-history=verified`);
}
db.close();
JS
    ;;
  fresh)
    # Each group gets its own sandbox, so groups run in parallel without sharing
    # state. Pre-build shared local images once before forking groups so five
    # parallel sandboxes do not race five identical Docker builds.
    run_id="hypercerts-entryway-$(date +%s)-$$"
    report_root="$root/tests/artifacts/$run_id"
    mkdir -p "$report_root" "$root/tests/.runtime"
    shared_runtime="${run_id}-shared:local"
    shared_browser="${run_id}-shared-browser:local"
    shared_oauth="${run_id}-shared-oauth:local"
    cleanup_shared_images() {
      docker --context "$DOCKER_CONTEXT" image rm -f "$shared_runtime" "$shared_browser" "$shared_oauth" >/dev/null 2>&1 || true
    }
    echo "Pre-building shared sandbox images..."
    docker --context "$DOCKER_CONTEXT" build --quiet -f "$root/tests/support/Dockerfile" -t "$shared_runtime" "$root"
    docker --context "$DOCKER_CONTEXT" build --quiet -f "$root/tests/support/Dockerfile.browser" -t "$shared_browser" "$root"
    docker --context "$DOCKER_CONTEXT" build --quiet -t "$shared_oauth" "$root/tests/atmosphere/examples/entryway-oauth-web-app"
    pids=() names=()
    # setsid gives each group its own process group, so cancellation reaches the
    # step a group is running, not only the group shell waiting on it.
    start_group() {
      local name=$1 subnet=$2; shift 2
      local group_project="$run_id-$name"
      local group_subnet=''
      if [[ "${SANDBOX_SNAPSHOT:-0}" == 1 && -z "${CI:-}" && -z "${GITHUB_ACTIONS:-}" ]]; then
        group_project="hypercerts-entryway-slot-$name"
        group_subnet="$subnet"
      fi
      ENTRYWAY_RUNTIME_IMAGE="$shared_runtime" ENTRYWAY_BROWSER_IMAGE="$shared_browser" \
        ENTRYWAY_OAUTH_APP_IMAGE="$shared_oauth" ENTRYWAY_NO_BUILD=1 \
        SANDBOX_PROJECT="$group_project" SANDBOX_SUBNET="$group_subnet" \
        ACCEPTANCE_REPORT_DIR="$report_root/$name" \
        setsid "$root/tests/local.sh" fresh-group "$@" > "$report_root/$name.log" 2>&1 &
      pids+=("$!") names+=("$name")
      echo "Started $name (log: $report_root/$name.log)"
    }
    stop_groups() {
      local pid
      for pid in "${pids[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
      wait
      cleanup_shared_images
    }
    trap 'stop_groups; exit 130' INT
    trap 'stop_groups; exit 143' TERM
    start_group incoming 172.30.241.0/24 incoming-public-journey incoming-public-failures
    start_group journeys 172.30.242.0/24 browser contracts resilience
    start_group migration 172.30.243.0/24 migration interop-acceptance
    start_group registry 172.30.244.0/24 registry-placement registry-mode-change registry-rotation
    start_group faults 172.30.245.0/24 plc-recovery process-crash managed-recovery authority-drills
    result=0
    for i in "${!pids[@]}"; do
      status=0
      wait "${pids[$i]}" || status=$?
      echo "${names[$i]}: exit $status"
      (( status == 0 )) || result=1
    done
    cleanup_shared_images
    echo "Run exit: $result; reports: $report_root"
    exit "$result"
    ;;
  fresh-group)
    # One disposable sandbox running the given steps in order, then removed.
    shift
    (( $# > 0 )) || { echo 'fresh-group needs at least one step' >&2; exit 2; }
    for step in "$@"; do
      case "$step" in
        _departure-facts-run|_incoming-before-signed-submit-run|_incoming-after-signed-publication-run|_incoming-stock-run|_transfer-history-run|_managed-return-restart-run|registry-bootstrap|registry-operator|browser|contracts|incoming-late-cutover|public-return-roundtrip|incoming-public-mechanisms|spaces-qualification|spaces-upgrade-drill|incoming-public-journey|incoming-public-shapes|incoming-public-failures|incoming-two-node|cross-entry-incoming-first|cross-entry-managed-first|account-lifecycle-two-node|rolling-restart-two-node|incoming-goat-journey|incoming-moover-journey|database-contracts|migration|migration-empty|reverify|interop-profile|interop-acceptance|plc-recovery|process-crash|managed-recovery|authority-drills|resilience|registry-stock-check|registry-skew|registry-enroll|registry-placement|registry-mode-change|registry-rotation|registry-placement-two-node|registry-drain|registry-drain-cancel|registry-existing-pds|incoming-mode-change|incoming-staged-drain) ;;
        *) echo "Unknown fresh-group step: $step" >&2; exit 2 ;;
      esac
    done
    if [[ "$*" == _managed-return-restart-run ]]; then
      export ENTRYWAY_TRANSFER_HISTORY=1 DATABASE_BACKEND=sqlite DEPLOYMENT_MODE=single-node
      unset DATABASE_URL ENTRYWAY_PROFILE_NODE_COUNT
    elif [[ " $* " == *" _managed-return-restart-run "* ]]; then
      echo 'managed-return-restart runs alone in its own fresh group' >&2; exit 2
    fi
    # The two-node profile is chosen at install time and start-up, so its
    # settings are exported here, before prepare and up, for every child step.
    # It runs alone: the other steps assume one Entryway container.
    for step in "$@"; do
      if [[ "$step" == _departure-facts-run ]]; then
        (( $# == 1 )) || { echo 'departure-facts runs in its own fresh group' >&2; exit 2; }
        # Stock profile on single-node SQLite: no staged pds1, no history host.
        unset ENTRYWAY_LATE_CUTOVER ENTRYWAY_TRANSFER_HISTORY DATABASE_URL ENTRYWAY_PROFILE_NODE_COUNT
        export DATABASE_BACKEND=sqlite DEPLOYMENT_MODE=single-node
      fi
      if [[ "$step" == _incoming-stock-run ]]; then
        (( $# == 1 )) || { echo 'incoming-stock runs in its own fresh group' >&2; exit 2; }
        unset ENTRYWAY_LATE_CUTOVER ENTRYWAY_TRANSFER_HISTORY
      fi
      if [[ "$step" == incoming-late-cutover || "$step" == _incoming-before-signed-submit-run || "$step" == _incoming-after-signed-publication-run ]]; then
        (( $# == 1 )) || { echo 'incoming-late-cutover runs in its own fresh group' >&2; exit 2; }
        export ENTRYWAY_LATE_CUTOVER=1
      fi
      if [[ "$step" == public-return-roundtrip ]]; then
        (( $# == 1 )) || { echo 'public-return-roundtrip runs in its own fresh group' >&2; exit 2; }
        export ENTRYWAY_LATE_CUTOVER=1
      fi
      if [[ "$step" == incoming-mode-change || "$step" == incoming-staged-drain ]]; then
        (( $# == 1 )) || { echo "$step runs in its own fresh group" >&2; exit 2; }
        export ENTRYWAY_LATE_CUTOVER=1
      fi
      if [[ "$step" == spaces-upgrade-drill ]]; then
        (( $# == 1 )) || { echo 'spaces-upgrade-drill runs in its own fresh group' >&2; exit 2; }
        export TEST_IMAGES=${TEST_IMAGES:-test}
        drain_group=1
      fi
      if [[ "$step" == incoming-two-node || "$step" == cross-entry-incoming-first || "$step" == cross-entry-managed-first || "$step" == account-lifecycle-two-node || "$step" == rolling-restart-two-node || "$step" == registry-placement-two-node ]]; then
        (( $# == 1 )) || { echo 'two-node journey runs alone in its own group' >&2; exit 2; }
        export DATABASE_BACKEND=postgresql DEPLOYMENT_MODE=multi-node ENTRYWAY_PROFILE_NODE_COUNT=2
        export DATABASE_URL=postgresql://authority_owner@entryway-postgres/account_authority
      fi
      if [[ "$step" == registry-existing-pds ]]; then
        (( $# == 1 )) || { echo 'registry-existing-pds runs in its own fresh group' >&2; exit 2; }
        unset ENTRYWAY_LATE_CUTOVER ENTRYWAY_TRANSFER_HISTORY DATABASE_URL ENTRYWAY_PROFILE_NODE_COUNT
        export DATABASE_BACKEND=sqlite DEPLOYMENT_MODE=single-node
        # The step retires nothing itself but enables and places on real hosts
        # for good: only the project this run creates, named by its token.
        drain_group=1
      fi
      if [[ "$step" == registry-drain || "$step" == registry-drain-cancel ]]; then
        # Retirement and cancellation are final: alone, in a project this run creates.
        (( $# == 1 )) && [[ "${SANDBOX_PROJECT:-}" == hypercerts-entryway ]] \
          || { echo "$step runs alone, in a project this run creates; leave SANDBOX_PROJECT unset" >&2; exit 2; }
        [[ "${ENTRYWAY_PROFILE_NODE_COUNT:-1}" != 2 || ( "${DATABASE_BACKEND:-}" == postgresql && "${DEPLOYMENT_MODE:-}" == multi-node && -n "${DATABASE_URL:-}" ) ]] \
          || { echo "$step on two nodes needs the two-node PostgreSQL profile settings" >&2; exit 2; }
        drain_group=1
      fi
    done
    # A group of only database contracts never runs the browser image.
    database_only=1
    for step in "$@"; do [[ "$step" == database-contracts ]] || database_only=0; done
    if (( database_only )); then export TEST_IMAGES=${TEST_IMAGES:-test}; fi
    # Cleanup removes the project's volumes, so never target the persistent project.
    if [[ "$SANDBOX_PROJECT" == hypercerts-entryway ]]; then
      export SANDBOX_PROJECT="hypercerts-entryway-group-$(date +%s)-$$"
      if [[ "$ACCEPTANCE_REPORT_DIR" == "$root/tests/artifacts" ]]; then
        export ACCEPTANCE_REPORT_DIR="$root/tests/artifacts/$SANDBOX_PROJECT"
        mkdir -p "$ACCEPTANCE_REPORT_DIR"
      fi
    fi
    mkdir -p "$root/tests/.runtime"
    [[ ! -L "$root/tests/.runtime" && "$(realpath "$root/tests/.runtime")" == "$root/tests/.runtime" ]] || { echo "Invalid runtime directory" >&2; exit 1; }
    incoming_owned=0
    managed_owned=0
    departure_owned=0
    [[ "$*" != _departure-facts-run ]] || departure_owned=1
    [[ "$*" != _managed-return-restart-run ]] || managed_owned=1
    if [[ "$*" == _incoming-before-signed-submit-run || "$*" == _incoming-after-signed-publication-run || "$*" == _incoming-stock-run ]]; then
      incoming_owned=1
      export ENTRYWAY_INCOMING_RESTART=1 DATABASE_BACKEND=sqlite DEPLOYMENT_MODE=single-node
      unset DATABASE_URL ENTRYWAY_PROFILE_NODE_COUNT
      temp=$(mktemp -d "$root/tests/.runtime/incoming-XXXXXXXXXXXXXXXXXXXXXXXX")
    elif (( managed_owned )); then
      temp=$(mktemp -d "$root/tests/.runtime/managed-return-XXXXXXXXXXXXXXXXXXXXXXXX")
    elif (( departure_owned )); then
      temp=$(mktemp -d "$root/tests/.runtime/departure-facts-XXXXXXXXXXXXXXXXXXXXXXXX")
    else
      temp=$(mktemp -d "$root/tests/.runtime/hypercerts-entryway-e2e.XXXXXX")
    fi
    export SANDBOX_CHECKOUT="$temp/atmosphereinabox"
    if [[ -n "${drain_group:-}" ]]; then
      # This run's ownership record for the drain targets: a private manifest
      # with a random token, as the other destructive targets keep.
      export REGISTRY_DRAIN_OWNER="$temp/registry-drain-owner.json"
      REGISTRY_DRAIN_TOKEN=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')
      export REGISTRY_DRAIN_TOKEN
      node -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ project: process.argv[2], checkout: process.argv[3], token: process.env.REGISTRY_DRAIN_TOKEN }), { mode: 0o600, flag: "wx" })' "$REGISTRY_DRAIN_OWNER" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT"
    fi
    if [[ "$*" == _managed-return-restart-run ]]; then
      # Same derivation as managed-return-owner-guard.mjs: sha256 of the bare name, no newline.
      export SANDBOX_PROJECT="hypercerts-entryway-group-$(printf '%s' "$(basename "$temp")" | sha256sum | cut -c1-32)"
      export ACCEPTANCE_REPORT_DIR="$root/tests/artifacts/$SANDBOX_PROJECT"
      for resource in container volume network; do
        args=(); [[ "$resource" != container ]] || args+=(--all)
        existing=$(docker --context "$DOCKER_CONTEXT" "$resource" ls "${args[@]}" -q --filter "label=com.docker.compose.project=$SANDBOX_PROJECT") || { rm -rf -- "$temp"; exit 1; }
        [[ -z "$existing" ]] || { echo 'Fresh managed-return project already has resources' >&2; rm -rf -- "$temp"; exit 1; }
      done
      for tag in "$SANDBOX_PROJECT:local" "$SANDBOX_PROJECT-browser:local" "$SANDBOX_PROJECT-pds-moover:local" "$SANDBOX_PROJECT-entryway-browser-client:latest" "$SANDBOX_PROJECT-entryway-oauth-web-app:latest"; do
        existing=$(docker --context "$DOCKER_CONTEXT" image ls -q --filter "reference=$tag") || { rm -rf -- "$temp"; exit 1; }
        [[ -z "$existing" ]] || { echo 'Fresh managed-return image tag already exists' >&2; rm -rf -- "$temp"; exit 1; }
      done
      mkdir -p "$ACCEPTANCE_REPORT_DIR"
      export MANAGED_RETURN_OWNER_MANIFEST="$temp/managed-return-owner.json"
      export MANAGED_RETURN_ALLOCATION_TOKEN
      MANAGED_RETURN_ALLOCATION_TOKEN=$(node --input-type=module -e 'import {randomBytes} from "node:crypto"; process.stdout.write(randomBytes(32).toString("hex"))')
      node --input-type=module - "$MANAGED_RETURN_OWNER_MANIFEST" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" <<'JS'
import {writeFileSync} from 'node:fs'
const [path,project,sandbox]=process.argv.slice(2)
writeFileSync(path,JSON.stringify({project,sandbox,token:process.env.MANAGED_RETURN_ALLOCATION_TOKEN}),{mode:0o600,flag:'wx'})
JS
    fi
    if (( departure_owned )); then
      # Every destructive target derives from this exclusively created directory,
      # never from an inherited selector. Even an improbable collision refuses.
      export SANDBOX_PROJECT="hypercerts-entryway-$(basename "$temp" | sha256sum | cut -c1-32)"
      export ACCEPTANCE_REPORT_DIR="$root/tests/artifacts/$SANDBOX_PROJECT"
      unset KEEP_FAILED_SANDBOX
      for resource in container volume network; do
        args=(); [[ "$resource" != container ]] || args+=(--all)
        existing=$(docker --context "$DOCKER_CONTEXT" "$resource" ls "${args[@]}" -q --filter "label=com.docker.compose.project=$SANDBOX_PROJECT") || { rm -rf -- "$temp"; exit 1; }
        [[ -z "$existing" ]] || { echo 'Fresh project already has resources' >&2; rm -rf -- "$temp"; exit 1; }
      done
      for tag in "$SANDBOX_PROJECT:local" "$SANDBOX_PROJECT-browser:local" "$SANDBOX_PROJECT-pds-moover:local" "$SANDBOX_PROJECT-entryway-browser-client:latest" "$SANDBOX_PROJECT-entryway-oauth-web-app:latest"; do
        existing=$(docker --context "$DOCKER_CONTEXT" image ls -q --filter "reference=$tag") || { rm -rf -- "$temp"; exit 1; }
        [[ -z "$existing" ]] || { echo 'Fresh project already has an image tag' >&2; rm -rf -- "$temp"; exit 1; }
      done
      mkdir -p "$ACCEPTANCE_REPORT_DIR"
      mkdir "$SANDBOX_CHECKOUT"
      mkdir -m 700 "$temp/bundle"
      export DEPARTURE_FACTS_OWNER_MANIFEST="$temp/owner.json"
      export DEPARTURE_FACTS_ALLOCATION_TOKEN
      DEPARTURE_FACTS_ALLOCATION_TOKEN=$(node --input-type=module -e 'import {randomBytes} from "node:crypto"; process.stdout.write(randomBytes(32).toString("hex"))')
      worktree_head=$(git -C "$root" rev-parse HEAD)
      node --input-type=module - "$DEPARTURE_FACTS_OWNER_MANIFEST" "$(basename "$temp")" "$worktree_head" "$DOCKER_CONTEXT" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "$temp/bundle" <<'JS'
import { writeFileSync } from 'node:fs'
const [path, runId, worktreeHead, context, project, checkout, bundle] = process.argv.slice(2)
writeFileSync(path, JSON.stringify({ runId, token: process.env.DEPARTURE_FACTS_ALLOCATION_TOKEN, worktreeHead, context, project, checkout, bundle }), { mode: 0o600, flag: 'wx' })
JS
    fi
    if [[ "$*" == _incoming-before-signed-submit-run || "$*" == _incoming-after-signed-publication-run || "$*" == _incoming-stock-run ]]; then
      # Derive all destructive targets from an exclusively-created directory,
      # not from inherited selectors. Refuse even an improbable Docker collision.
      export SANDBOX_PROJECT="hypercerts-entryway-$(basename "$temp" | sha256sum | cut -c1-32)"
      export ACCEPTANCE_REPORT_DIR="$root/tests/artifacts/$SANDBOX_PROJECT"
      unset KEEP_FAILED_SANDBOX
      for resource in container volume network; do
        args=(); [[ "$resource" != container ]] || args+=(--all)
        existing=$(docker --context "$DOCKER_CONTEXT" "$resource" ls "${args[@]}" -q --filter "label=com.docker.compose.project=$SANDBOX_PROJECT") || { rm -rf -- "$temp"; exit 1; }
        [[ -z "$existing" ]] || { echo 'Fresh project already has resources' >&2; rm -rf -- "$temp"; exit 1; }
      done
      for tag in "$SANDBOX_PROJECT:local" "$SANDBOX_PROJECT-browser:local" "$SANDBOX_PROJECT-pds-moover:local" "$SANDBOX_PROJECT-entryway-browser-client:latest" "$SANDBOX_PROJECT-entryway-oauth-web-app:latest"; do
        existing=$(docker --context "$DOCKER_CONTEXT" image ls -q --filter "reference=$tag") || { rm -rf -- "$temp"; exit 1; }
        [[ -z "$existing" ]] || { echo 'Fresh project already has an image tag' >&2; rm -rf -- "$temp"; exit 1; }
      done
      mkdir -p "$ACCEPTANCE_REPORT_DIR"
      mkdir "$SANDBOX_CHECKOUT"
      export INCOMING_OWNER_MANIFEST="$temp/owner.json"
      node --input-type=module - "$INCOMING_OWNER_MANIFEST" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "$DOCKER_CONTEXT" <<'JS'
import { writeFileSync } from 'node:fs'
const [path, project, checkout, context] = process.argv.slice(2)
writeFileSync(path, JSON.stringify({ project, checkout, context }), { mode: 0o600, flag: 'wx' })
JS
      tree=$(git -C "$root" write-tree)
      mkdir "$temp/source"
      git -C "$root" archive "$tree" | tar -x -C "$temp/source"
      git -C "$root" ls-tree -r --name-only "$tree" -- src tests/browser/incoming-late-cutover.spec.mjs tests/browser/incoming-public-journey.spec.mjs tests/support/helpers tests/support/incoming-staged-projection.mjs tests/playwright.config.mjs package.json package-lock.json > "$temp/source-files"
      printf '%s\n' "$tree" > "$ACCEPTANCE_REPORT_DIR/source-tree.txt"
      cp "$temp/source-files" "$ACCEPTANCE_REPORT_DIR/source-files.txt"
      export INCOMING_SOURCE_FILES="$temp/source-files"
      run_root="$temp/source"
      run_guard_root="$run_root"
    else
      run_root="$root"
    fi
    guard_managed_return() {
      node "$root/tests/support/managed-return-owner-guard.mjs" "$MANAGED_RETURN_OWNER_MANIFEST" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" || return 1
      if [[ -f "$SANDBOX_CHECKOUT/compose.yaml" && ! -f "$SANDBOX_CHECKOUT/state/manifest.json" ]]; then return 1; fi
      if [[ -f "$SANDBOX_CHECKOUT/state/manifest.json" ]]; then
        node --input-type=module - "$SANDBOX_CHECKOUT/state/manifest.json" "$SANDBOX_PROJECT" <<'JS'
import {readFileSync} from 'node:fs'
const [path,project]=process.argv.slice(2)
if(JSON.parse(readFileSync(path,'utf8')).project!==project) throw Error('ManagedReturnStateOwnerMismatch')
JS
      fi
      if [[ -f "$SANDBOX_CHECKOUT/compose.yaml" ]]; then
        node "$root/tests/support/managed-return-compose-guard.mjs" "$DOCKER_CONTEXT" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "$root" base || return 1
        MANAGED_RETURN_FAULT_CONFIG=/app/artifacts/validation/fault-config.json node "$root/tests/support/managed-return-compose-guard.mjs" "$DOCKER_CONTEXT" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "$root" overlay || return 1
      fi
    }
    cleanup() {
      result=$?
      if (( managed_owned )) && ! guard_managed_return; then
        echo "Managed-return ownership not established; preserving project $SANDBOX_PROJECT" >&2
        exit 1
      fi
      if (( incoming_owned && result == 75 )); then
        echo "Guard rejected this run; preserved $temp without teardown" >&2
        exit 75
      fi
      if (( incoming_owned )) && ! { guard_incoming_owner state && guard_incoming_compose; }; then
        echo "Ownership not established; preserved $temp without teardown" >&2
        exit 1
      fi
      if (( departure_owned && result == 75 )); then
        echo "Guard rejected this run; preserved $temp without teardown" >&2
        exit 75
      fi
      if (( departure_owned )); then
        # Before the sandbox exists there is no state to compare; the owner
        # manifest alone must still hold.
        state_check=''
        [[ ! -f "$SANDBOX_CHECKOUT/state/manifest.json" ]] || state_check=state
        guard_departure_owner "$state_check" || { echo "Ownership not established; preserved $temp without teardown" >&2; exit 1; }
      fi
      keep_failed=${KEEP_FAILED_SANDBOX:-0}
      # Owner decision D-2c: a bundle may outlive a failed run only while a
      # root-cause pass holds it; `departure-facts-release` closes the pass.
      if (( departure_owned )) && [[ "${DEPARTURE_FACTS_HOLD_BUNDLE:-0}" == 1 ]]; then keep_failed=1; fi
      if (( result != 0 )) && [[ "$keep_failed" == 1 ]]; then
        echo "Preserved project $SANDBOX_PROJECT at $temp" >&2
        if (( departure_owned )); then echo "Held bundle for root-cause pass: $temp (close it with ./tests/local.sh departure-facts-release $temp)" >&2; fi
      else
        if (( departure_owned )); then printf 'departure-facts phase=teardown status=started\n'; fi
        if [[ -f "$SANDBOX_CHECKOUT/compose.yaml" ]] \
          && ! { docker --context "$DOCKER_CONTEXT" compose --project-name "$SANDBOX_PROJECT" -f "$SANDBOX_CHECKOUT/compose.yaml" -f "$run_root/tests/atmosphere/stacks/incoming-source-mail.yaml" --profile '*' down --volumes --remove-orphans \
            && assert_project_empty "$SANDBOX_PROJECT"; }; then
          echo "Scoped cleanup failed; preserved $temp for project $SANDBOX_PROJECT" >&2
          (( result != 0 )) || result=1
          echo "Group exit: $result; reports: $ACCEPTANCE_REPORT_DIR"
          exit "$result"
        fi
        if (( departure_owned )); then
          sweep_status=0
          sweep_departure_helpers || sweep_status=$?
          if (( sweep_status == 2 )); then
            echo "A helper container survived; preserved $temp for project $SANDBOX_PROJECT" >&2
            echo "Group exit: 1; reports: $ACCEPTANCE_REPORT_DIR"
            exit 1
          fi
          (( sweep_status == 0 )) || result=1
        fi
        if [[ "${ENTRYWAY_TRANSFER_HISTORY:-0}" == 1 ]] || (( incoming_owned )) || (( departure_owned )); then
          tags_absent=1
          for tag in "$SANDBOX_PROJECT:local" "$SANDBOX_PROJECT-browser:local" "$SANDBOX_PROJECT-pds-moover:local" "$SANDBOX_PROJECT-entryway-browser-client:latest" "$SANDBOX_PROJECT-entryway-oauth-web-app:latest"; do
            existing=$(docker --context "$DOCKER_CONTEXT" image ls -q --filter "reference=$tag") || { result=1; tags_absent=0; continue; }
            if [[ -n "$existing" ]]; then
              docker --context "$DOCKER_CONTEXT" image rm "$tag" || { result=1; tags_absent=0; }
            fi
            existing=$(docker --context "$DOCKER_CONTEXT" image ls -q --filter "reference=$tag") || { result=1; tags_absent=0; continue; }
            if [[ -n "$existing" ]]; then
              echo "Image tag survived cleanup: $tag" >&2
              result=1
              tags_absent=0
            else
              printf 'image-tag-absent=%s\n' "$tag"
            fi
          done
          (( tags_absent == 0 )) || echo 'project-image-tags=absent'
          for resource in volume network; do
            leftover=$(docker --context "$DOCKER_CONTEXT" "$resource" ls -q --filter "label=com.docker.compose.project=$SANDBOX_PROJECT") || { result=1; continue; }
            if [[ -n "$leftover" ]]; then echo "Project $resource survived cleanup" >&2; result=1; else echo "project-$resource=absent"; fi
          done
        fi
        rm -rf -- "$temp"
        if [[ -e "$temp" ]]; then echo 'Checkout survived cleanup' >&2; result=1; else echo 'disposable-checkout=absent'; fi
        if (( departure_owned )); then [[ ! -e "$temp/bundle" ]] && echo 'bundle=absent' || { echo 'Bundle survived cleanup' >&2; result=1; }; fi
      fi
      echo "Group exit: $result; reports: $ACCEPTANCE_REPORT_DIR"
      exit "$result"
    }
    trap cleanup EXIT
    exit_on_signals
    # Bash defers a trap until a foreground child ends, so the departure-facts
    # step runs in the background and is waited for: a signal reaches this shell
    # at once, stops the step's process group (the runner stops its legs) and
    # leaves through the cleanup above.
    departure_pid=''
    stop_departure() {
      [[ -z "$departure_pid" ]] && return 0
      kill -TERM -- "-$departure_pid" 2>/dev/null || true
      wait "$departure_pid" 2>/dev/null || true
    }
    run_departure_step() {
      local status=0 pending=''
      # Until the pid is known the traps only record the signal, so teardown
      # never starts while the step could still be running unregistered.
      trap 'pending=130' INT
      trap 'pending=143' TERM
      setsid "$run_root/tests/local.sh" _departure-facts-run &
      departure_pid=$!
      trap 'stop_departure; exit 130' INT
      trap 'stop_departure; exit 143' TERM
      if [[ -n "$pending" ]]; then stop_departure; exit "$pending"; fi
      wait "$departure_pid" || status=$?
      departure_pid=''
      return "$status"
    }
    if [[ "$*" == _managed-return-restart-run ]]; then guard_managed_return || exit 1; fi
    if (( departure_owned )); then guard_departure_owner || exit 75; fi
    snapshot_eligible() {
      [[ "${SANDBOX_SNAPSHOT:-0}" == 1 && -z "${CI:-}" && -z "${GITHUB_ACTIONS:-}" && "${ENTRYWAY_INCOMING_RESTART:-0}" != 1 && "${departure_owned:-0}" != 1 && "$1" != _managed-return-restart-run ]]
    }
    snapshot_restored=0
    if snapshot_eligible "$*" && SOURCE_CHECKOUT="$run_root" node "$run_root/tests/support/sandbox-snapshot.mjs" exists; then
      "$run_root/tests/local.sh" snapshot-restore
      snapshot_restored=1
    fi
    if (( ! snapshot_restored )); then
      "$run_root/tests/local.sh" prepare
      if [[ "$*" == _managed-return-restart-run ]]; then guard_managed_return || exit 1; fi
      if (( departure_owned )); then guard_departure_owner state || exit 75; fi
      if (( incoming_owned )); then
        guard_incoming_owner state || exit 75
        guard_incoming_compose || exit 75
      fi
      "$run_root/tests/local.sh" up
      if snapshot_eligible "$*"; then
        "$run_root/tests/local.sh" snapshot-capture
        "$run_root/tests/local.sh" up
      fi
    else
      "$run_root/tests/local.sh" up
    fi
    for step in "$@"; do
      echo "== $step"
      if [[ "$step" == _departure-facts-run ]]; then
        run_departure_step
      elif [[ "$step" == incoming-late-cutover ]]; then
        "$root/tests/local.sh" _incoming-late-cutover-run
      elif [[ "$step" == public-return-roundtrip ]]; then
        "$root/tests/local.sh" _public-return-roundtrip-run
      elif [[ "$step" == incoming-mode-change ]]; then
        "$root/tests/local.sh" _incoming-mode-change-run
      elif [[ "$step" == incoming-staged-drain ]]; then
        "$root/tests/local.sh" _incoming-staged-drain-run
      elif [[ "$step" == spaces-upgrade-drill ]]; then
        "$root/tests/local.sh" _spaces-upgrade-drill-run
      else
        "$run_root/tests/local.sh" "$step"
      fi
    done
    ;;
  prepare)
    if test -f state/manifest.json; then guard_project; fi
    "$root/tests/atmosphere/prepare.sh"
    cd "$sandbox"
    if test -f state/manifest.json; then
      aiab_cmd status
      aiab_cmd check
    else
      aiab_cmd create --manifest "$root/tests/sandbox.json" --project "$project" --subnet "${SANDBOX_SUBNET:-auto}"
      aiab_cmd check
    fi
    verify_pds_release_image
    ;;
  snapshot-capture)
    require_state
    SOURCE_CHECKOUT="$root" node "$root/tests/support/sandbox-snapshot.mjs" capture
    ;;
  snapshot-restore)
    SOURCE_CHECKOUT="$root" node "$root/tests/support/sandbox-snapshot.mjs" restore
    ;;
  up)
    if [[ "${ENTRYWAY_INCOMING_RESTART:-0}" == 1 ]]; then
      guard_incoming_owner state || exit 75
      guard_incoming_compose || exit 75
    fi
    if [[ -n ${DEPARTURE_FACTS_OWNER_MANIFEST:-} ]]; then guard_departure_owner state || exit 75; fi
    require_state
    # Pre-seed REGISTRY_TEST_GATEWAY_IP from the committed subnet so configure.mjs
    # writes registry-targets.json on first boot and skips the first Entryway restart.
    if [[ -z "${REGISTRY_TEST_GATEWAY_IP:-}" ]]; then
      pre_access=$(aiab_cmd access --json 2>/dev/null || true)
      if [[ -n "$pre_access" ]]; then
        pre_gw=$(node --input-type=module -e 'try{const a=JSON.parse(process.argv[1]);if(a?.network?.httpsGatewayAddress)process.stdout.write(a.network.httpsGatewayAddress)}catch{}' "$pre_access")
        if [[ -n "$pre_gw" ]]; then export REGISTRY_TEST_GATEWAY_IP="$pre_gw"; fi
      fi
    fi
    if [[ "${DATABASE_BACKEND:-sqlite}" == postgresql ]]; then
      compose up -d --wait entryway-postgres
    fi
    if [[ "${ENTRYWAY_NO_BUILD:-0}" == 1 || "${ENTRYWAY_PREBUILT_RUNTIME:-0}" == 1 ]]; then
      aiab_cmd up
    else
      aiab_cmd up --build
    fi
    compose up -d --wait --no-deps pds3
    verify_pds_release_running
    record_sandbox_plc_image
    if [[ "${ENTRYWAY_NO_BUILD:-0}" != 1 ]]; then
      compose build "${test_images[@]}"
    fi
    aiab_cmd access --json > "$sandbox/access.json"
    node "$root/tests/atmosphere/validate-access.mjs" "$sandbox/access.json" "$project"
    # Every sandbox enrolls and enables all its hosts in a bootstrapped
    # registry before any journey runs.
    "$root/tests/local.sh" registry-enroll
    ;;
  managed-create-barrier)
    require_state
    shift
    [[ "${1:-}" == -- ]] && shift
    bash "$root/tests/support/run-managed-create-barrier.sh" "$root" "$sandbox" "$project" "$@"
    ;;
  registry-enroll)
    if [[ "${ENTRYWAY_INCOMING_RESTART:-0}" == 1 ]]; then
      guard_incoming_owner state || exit 75
      guard_incoming_compose || exit 75
    fi
    require_state
    registry_gateway=$(node --input-type=module -e 'import {readFileSync} from "node:fs"; const access=JSON.parse(readFileSync(process.argv[1], "utf8")); console.log(access.network.httpsGatewayAddress)' "$sandbox/access.json")
    registry_nodes=(entryway)
    [[ "${ENTRYWAY_PROFILE_NODE_COUNT:-1}" == 2 ]] && registry_nodes+=(entryway-replica)
    registry_prepare=$(mktemp "$sandbox/.registry-prepare.XXXXXX")
    compose run --rm --no-deps -e "REGISTRY_TEST_GATEWAY_IP=$registry_gateway" configure node tests/support/prepare-registry.mjs > "$registry_prepare"
    cat "$registry_prepare"
    if grep -q '^registry-targets=updated$' "$registry_prepare"; then
      # The verifier snapshot is taken at process start; dial-address changes
      # take effect only after a restart of every Entryway node.
      echo 'registry-targets changed; restarting entryway nodes'
      if [[ "${ENTRYWAY_INCOMING_RESTART:-0}" == 1 ]]; then
        guard_incoming_owner state || exit 75
        guard_incoming_compose || exit 75
      fi
      compose restart "${registry_nodes[@]}"
      compose up -d --wait "${registry_nodes[@]}"
      wait_profile_ingress_ready
    fi
    rm -f "$registry_prepare"
    registry_associate=$(mktemp "$sandbox/.registry-enroll.XXXXXX")
    compose run --rm --no-deps test node tests/support/enroll-registry.mjs associate > "$registry_associate"
    cat "$registry_associate"
    if grep -q 'activated=true' "$registry_associate"; then
      # A node started in the bootstrap phase serves administration only until
      # restarted into the serving phase.
      if [[ "${ENTRYWAY_INCOMING_RESTART:-0}" == 1 ]]; then
        guard_incoming_owner state || exit 75
        guard_incoming_compose || exit 75
      fi
      compose restart "${registry_nodes[@]}"
      compose up -d --wait "${registry_nodes[@]}"
      wait_profile_ingress_ready
    fi
    rm -f "$registry_associate"
    compose run --rm --no-deps test node tests/support/enroll-registry.mjs enable
    ;;
  incoming-before-signed-submit)
    export ENTRYWAY_INCOMING_RESTART=1
    exec "$root/tests/local.sh" fresh-group _incoming-before-signed-submit-run
    ;;
  incoming-after-signed-publication)
    exec "$root/tests/local.sh" fresh-group _incoming-after-signed-publication-run
    ;;
  incoming-stock)
    exec "$root/tests/local.sh" fresh-group _incoming-stock-run
    ;;
  _incoming-stock-run)
    guard_incoming_owner state
    guard_incoming_compose
    expected=$(mktemp "$sandbox/.stock-expected.XXXXXX")
    browser_hashes=$(mktemp "$sandbox/.stock-browser.XXXXXX")
    entryway_hashes=$(mktemp "$sandbox/.stock-entryway.XXXXXX")
    (cd "$root" && xargs -d '\n' sha256sum < "$INCOMING_SOURCE_FILES") > "$expected"
    docker --context "$DOCKER_CONTEXT" run --rm -i --entrypoint sh "$project-browser:local" -c 'cd /app && xargs -d "\n" sha256sum' < "$INCOMING_SOURCE_FILES" > "$browser_hashes"
    docker --context "$DOCKER_CONTEXT" exec -i "${project}-entryway-1" sh -c 'cd /app && xargs -d "\n" sha256sum' < "$INCOMING_SOURCE_FILES" > "$entryway_hashes"
    cmp "$expected" "$browser_hashes"
    cmp "$expected" "$entryway_hashes"
    pds1=$(docker --context "$DOCKER_CONTEXT" inspect "${project}-pds1-1" --format '{{.Image}}')
    pds2=$(docker --context "$DOCKER_CONTEXT" inspect "${project}-pds2-1" --format '{{.Image}}')
    pds3=$(docker --context "$DOCKER_CONTEXT" inspect "${project}-pds3-1" --format '{{.Image}}')
    node --input-type=module - "$ACCEPTANCE_REPORT_DIR/stock-provenance.json" "$project" "$pds1" "$pds2" "$pds3" <<'JS'
import { writeFileSync } from 'node:fs'
const [path, project, pds1, pds2, pds3] = process.argv.slice(2)
writeFileSync(path, JSON.stringify({ project, sourceParity: { browser: true, entryway: true }, runtimePdsImageIds: { pds1, pds2, pds3 } }, null, 2) + '\n')
JS
    rm -f "$expected" "$browser_hashes" "$entryway_hashes"
    exec "$root/tests/local.sh" incoming-public-journey
    ;;
  _incoming-before-signed-submit-run|_incoming-after-signed-publication-run)
    guard_incoming_owner state
    guard_incoming_compose
    require_state
    prepare_incoming_access
    cutpoint=before
    [[ "$command" != _incoming-after-signed-publication-run ]] || cutpoint=after
    promote_staged_incoming_host
    bash "$root/tests/support/run-incoming-before-signed-submit.sh" "$root" "$sandbox" "$project" "$DOCKER_CONTEXT" "$cutpoint"
    ;;
  incoming-late-cutover)
    exec "$root/tests/local.sh" fresh-group incoming-late-cutover
    ;;
  _incoming-late-cutover-run)
    require_state
    prepare_incoming_access
    # Enrollment is stock; a real mode change (successor, restart, check,
    # promote with the operator's declaration) makes pds1 stage-capable.
    promote_staged_incoming_host
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" \
      -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e INCOMING_LATE_CUTOVER=1 \
      browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/incoming-late-cutover.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  public-return-roundtrip)
    exec "$root/tests/local.sh" fresh-group public-return-roundtrip
    ;;
  _public-return-roundtrip-run)
    require_state
    prepare_incoming_access
    promote_staged_incoming_host
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" \
      -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e PUBLIC_RETURN_ROUNDTRIP=1 \
      browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/public-return-roundtrip.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  registry-placement)
    require_state
    prepare_incoming_access
    # Node placement in the registry: configured order, a drained host, an
    # unhealthy preferred host, a requested host that cannot take the account.
    # Specs cannot drain or stop hosts, so each phase is a browser run and the
    # controller changes the hosts between phases. Cross-phase state is one
    # private file outside the artifact directory. The exit trap always starts
    # pds1 again and enables it, then removes the state.
    placement_state=$(mktemp -d "$sandbox/.registry-placement.XXXXXX")
    placement_restore() {
      compose up -d --wait pds1 || return
      registry_admin wait-healthy pds1 || return
      registry_admin show pds1 lifecycle=enabled > /dev/null 2>&1 || registry_admin lifecycle pds1 enable
    }
    trap 'result=$?; placement_restore || (( result )) || result=1; rm -rf -- "$placement_state" || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    placement() {
      local phase=$1
      printf 'placement-phase=%s status=started\n' "$phase"
      compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" --volume "$placement_state:/run/registry-placement" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e REGISTRY_PLACEMENT=1 -e "REGISTRY_PLACEMENT_PHASE=$phase" -e REGISTRY_PLACEMENT_STATE=/run/registry-placement/state.json browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/registry-placement-$phase.log" | python3 "$root/scripts/ci-summary.py"
    }
    registry_admin show pds1 lifecycle=enabled health=healthy
    registry_admin show pds2 lifecycle=enabled health=healthy
    placement accounts
    registry_admin lifecycle pds1 drain
    placement drained
    registry_admin wait-healthy pds1
    registry_admin lifecycle pds1 enable
    registry_admin show pds1 lifecycle=enabled
    compose stop pds1
    registry_admin wait-unhealthy pds1
    placement unhealthy
    registry_admin show pds1 lifecycle=enabled health=unhealthy
    compose up -d --wait pds1
    registry_admin wait-healthy pds1
    placement recovered
    ;;
  registry-drain)
    require_state
    require_fresh_project
    prepare_incoming_access
    # Drain a host, restart Entryway, then retire it: retirement is final, so
    # this runs only in a project this run created. The controller drives the
    # hosts between browser phases; the exit trap removes the private state.
    drain_state=$(mktemp -d "$sandbox/.registry-drain.XXXXXX")
    trap 'result=$?; rm -rf -- "$drain_state" || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    registry_admin show pds1 lifecycle=enabled health=healthy
    registry_admin show pds2 lifecycle=enabled health=healthy
    drain_phase accounts
    registry_admin drain-start pds1 pds2
    registry_admin drain-status pds1 state=active items=6
    drain_phase started
    registry_admin retire-refused pds1 PdsRetirementBlocked
    registry_admin wait-drain pds1 state=active 'complete>=1'
    # Refused while the run is active: the status read after it must still say
    # active. It also gives the run id and the complete count, read just before
    # the nodes stop; the run must still have items open then.
    registry_admin retire-refused pds1 PdsRetirementBlocked
    marked=$(registry_admin drain-status pds1 state=active | tail -n 1)
    read -r run_id complete_before < <(node -e 'const run = JSON.parse(require("node:fs").readFileSync(0, "utf8")); console.log(run.id, run.complete)' <<< "$marked")
    restart_entryway_nodes
    registry_admin drain-resumed pds1 "$run_id" "$complete_before"
    registry_admin measure-reads pds1
    drain_phase moved
    registry_admin retirement-status pds1 references=blocked retainedSources=6 active=0
    registry_admin retire-refused pds1 PdsRetirementBlocked
    registry_admin release-retention pds1
    registry_admin retirement-status pds1 references=mapped released=current
    registry_admin lifecycle pds1 retire
    registry_admin show pds1 lifecycle=retired
    drain_phase guarded
    ;;
  registry-drain-cancel)
    require_state
    require_fresh_project
    prepare_incoming_access
    # A stopped source, a cancel and a second run, in a project of its own
    # because the other target retires pds1. The exit trap starts pds1 again,
    # cancels a run left active and enables it, then removes the state.
    drain_state=$(mktemp -d "$sandbox/.registry-drain.XXXXXX")
    drain_restore() {
      compose up -d --wait pds1 || return
      registry_admin wait-healthy pds1 || return
      if registry_admin drain-status pds1 state=active > /dev/null 2>&1; then registry_admin drain-cancel pds1 || return; fi
      registry_admin show pds1 lifecycle=enabled > /dev/null 2>&1 || registry_admin lifecycle pds1 enable
    }
    trap 'result=$?; drain_restore || (( result )) || result=1; rm -rf -- "$drain_state" || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    registry_admin show pds1 lifecycle=enabled health=healthy
    registry_admin show pds2 lifecycle=enabled health=healthy
    # Six accounts and a stopped source: the run holds while pds1 is down and
    # finishes with no command once it is back.
    drain_phase cancel-accounts
    registry_admin drain-start pds1 pds2
    registry_admin wait-drain pds1 state=active 'complete>=1'
    compose stop pds1
    registry_admin wait-unhealthy pds1
    registry_admin wait-drain pds1 state=active sourceReadable=false
    # Two worker intervals (30 s each) and a margin, sampled every second.
    registry_admin drain-quiet pds1 70
    compose up -d --wait pds1
    registry_admin wait-healthy pds1
    registry_admin wait-drain pds1 state=complete
    drain_phase drained
    registry_admin lifecycle pds1 enable
    registry_admin show pds1 lifecycle=enabled
    # Six more accounts, a cancel right after the first completion, enable.
    drain_phase second-accounts
    registry_admin drain-start pds1 pds2
    registry_admin enable-refused pds1 PdsDrainConflict
    registry_admin wait-drain pds1 state=active 'complete>=1'
    registry_admin drain-cancel pds1
    registry_admin wait-drain pds1 state=cancelled admitted=0 finishing=0
    drain_phase cancelled
    registry_admin lifecycle pds1 enable
    registry_admin show pds1 lifecycle=enabled
    drain_phase reenabled
    registry_admin drain-start pds1 pds2
    registry_admin wait-drain pds1 state=complete
    drain_phase restarted
    ;;
  registry-mode-change)
    require_state
    prepare_incoming_access
    # A real mode change of pds1 on stock hosts: stock to staged and back.
    # Each change is successor, PDS restart, check, promote with the operator's
    # declaration, Entryway restart. Cross-phase state is one private file
    # outside the artifact directory, removed whatever the outcome.
    mode_state=$(mktemp -d "$sandbox/.registry-mode-change.XXXXXX")
    trap 'result=$?; rm -rf -- "$mode_state" || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    mode_phase() {
      local phase=$1
      printf 'mode-change-phase=%s status=started\n' "$phase"
      compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" --volume "$mode_state:/run/registry-mode-change" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e REGISTRY_MODE_CHANGE=1 -e "REGISTRY_MODE_CHANGE_PHASE=$phase" -e REGISTRY_MODE_CHANGE_STATE=/run/registry-mode-change/state.json browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/registry-mode-change-$phase.log" | python3 "$root/scripts/ci-summary.py"
    }
    # The sandbox PDS reads no mode flag, so the restart applies no setting;
    # the declaration is a fixture declaration (see registry-admin.mjs).
    change_mode() {
      local mode=$1
      registry_admin stage pds1 mode "$mode"
      compose restart pds1
      compose up -d --wait pds1
      registry_admin promote pds1 --mode-declared
      restart_entryway_observed
      registry_admin wait-healthy pds1
    }
    registry_admin show pds1 activeRevision=1 staged=false lifecycle=enabled candidate=none
    mode_phase prepare
    registry_admin stage pds1 mode staged --expect-blocked
    mode_phase finish-claimed
    change_mode staged
    registry_admin show pds1 activeRevision=2 staged=true lifecycle=enabled candidate=none
    mode_phase after-staged
    change_mode stock
    registry_admin show pds1 activeRevision=3 staged=false lifecycle=enabled candidate=none
    mode_phase after-stock
    ;;
  incoming-mode-change)
    exec "$root/tests/local.sh" fresh-group incoming-mode-change
    ;;
  _incoming-mode-change-run)
    require_state
    prepare_incoming_access
    # Local acceptance on the pinned capability build (fresh-group exports
    # ENTRYWAY_LATE_CUTOVER). A real mode change of pds1 in both directions,
    # each as stage, PDS restart, promote with the operator's declaration and
    # Entryway restart, with a staged migration claimed under the staged mode,
    # refused a mode change while unfinished, and completed after a restart.
    # Cross-phase state is one private file outside the artifact directory.
    mode_state=$(mktemp -d "$sandbox/.incoming-mode-change.XXXXXX")
    trap 'result=$?; rm -rf -- "$mode_state" || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    mode_phase() {
      local phase=$1
      printf 'mode-change-phase=%s status=started\n' "$phase"
      compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" --volume "$mode_state:/run/registry-mode-change" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e REGISTRY_MODE_CHANGE=1 -e MODE_CHANGE_LIVE=1 -e "REGISTRY_MODE_CHANGE_PHASE=$phase" -e REGISTRY_MODE_CHANGE_STATE=/run/registry-mode-change/state.json browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/incoming-mode-change-$phase.log" | python3 "$root/scripts/ci-summary.py"
    }
    # The sandbox PDS reads no mode flag, so the restart applies no setting;
    # the declaration is a fixture declaration (see registry-admin.mjs).
    change_mode() {
      local mode=$1
      registry_admin stage pds1 mode "$mode"
      compose restart pds1
      compose up -d --wait pds1
      registry_admin promote pds1 --mode-declared
      restart_entryway_observed
      registry_admin wait-healthy pds1
    }
    registry_admin show pds1 activeRevision=1 staged=false lifecycle=enabled candidate=none
    mode_phase unclaimed
    change_mode staged
    registry_admin show pds1 activeRevision=2 staged=true lifecycle=enabled candidate=none
    mode_phase after-staged
    mode_phase staged-claim
    registry_admin stage pds1 mode stock --expect-blocked
    restart_entryway_observed
    mode_phase staged-finish
    change_mode stock
    registry_admin show pds1 activeRevision=3 staged=false lifecycle=enabled candidate=none
    mode_phase after-stock
    ;;
  incoming-staged-drain)
    exec "$root/tests/local.sh" fresh-group incoming-staged-drain
    ;;
  _incoming-staged-drain-run)
    require_state
    prepare_incoming_access
    # Local acceptance on the pinned capability build (fresh-group exports
    # ENTRYWAY_LATE_CUTOVER): drain pds1 while it holds an active account and a
    # claimed deactivated staged arrival, exclude new placements, preserve the
    # arrival's pinned recovery path across restart, and refuse retirement while
    # the reservation or arrival retention obligation remains outstanding.
    staged_drain_state=$(mktemp -d "$sandbox/.incoming-staged-drain.XXXXXX")
    trap 'result=$?; rm -rf -- "$staged_drain_state" || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    staged_drain_phase() {
      local phase=$1
      printf 'staged-drain-phase=%s status=started\n' "$phase"
      compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" --volume "$staged_drain_state:/run/registry-staged-drain" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e REGISTRY_STAGED_DRAIN=1 -e "REGISTRY_STAGED_DRAIN_PHASE=$phase" -e REGISTRY_STAGED_DRAIN_STATE=/run/registry-staged-drain/state.json browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/incoming-staged-drain-$phase.log" | python3 "$root/scripts/ci-summary.py"
    }
    registry_admin show pds1 activeRevision=1 staged=false lifecycle=enabled candidate=none
    registry_admin show pds2 lifecycle=enabled health=healthy
    registry_admin stage pds1 mode staged
    compose restart pds1
    compose up -d --wait pds1
    registry_admin promote pds1 --mode-declared
    restart_entryway_observed
    registry_admin wait-healthy pds1
    registry_admin show pds1 activeRevision=2 staged=true lifecycle=enabled candidate=none
    staged_drain_phase setup
    registry_admin drain-start pds1 pds2
    registry_admin drain-status pds1 state=active items=2
    staged_drain_phase draining
    registry_admin wait-drain pds1 state=active complete=1 admitted=1
    registry_admin retirement-status pds1 references=blocked claimedArrivals=1 provisioning=1 active=0 retainedSources=1
    registry_admin retire-refused pds1 PdsRetirementBlocked
    registry_admin drain-cancel pds1
    registry_admin wait-drain pds1 state=cancelled complete=1 cancelled=1 admitted=0 finishing=0
    registry_admin show pds1 lifecycle=draining
    registry_admin retire-refused pds1 PdsRetirementBlocked
    restart_entryway_observed
    staged_drain_phase recover
    registry_admin show pds1 lifecycle=draining
    registry_admin retirement-status pds1 references=blocked active=1 claimedArrivals=0 retainedSources=1
    registry_admin retire-refused pds1 PdsRetirementBlocked
    ;;
  registry-rotation)
    require_state
    prepare_incoming_access
    # Credential rotation of an associated host without re-enrolling it: the
    # outbound admin password and the inbound callback token of pds2, then the
    # registry keyring. Every rotation follows the runbook: stage a successor,
    # apply on the PDS and restart it, check, promote. The previous secrets
    # copied to /fixture for the probe are deleted by the exit trap, and so is
    # the private cross-phase state. Rotation rewrites sandbox secrets, so this
    # runs last in its sandbox.
    rotation_state=$(mktemp -d "$sandbox/.registry-rotation.XXXXXX")
    rotation_cleanup() {
      compose run --rm --no-deps configure node -e 'const fs = require("fs"); for (const name of fs.readdirSync("/fixture")) if (name.startsWith("previous-")) fs.unlinkSync(`/fixture/${name}`)'
    }
    trap 'result=$?; rotation_cleanup || (( result )) || result=1; rm -rf -- "$rotation_state" || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    rotation_phase() {
      local phase=$1
      printf 'rotation-phase=%s status=started\n' "$phase"
      compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" --volume "$rotation_state:/run/registry-rotation" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e REGISTRY_ROTATION=1 -e "REGISTRY_ROTATION_PHASE=$phase" -e REGISTRY_ROTATION_STATE=/run/registry-rotation/state.json browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/registry-rotation-$phase.log" | python3 "$root/scripts/ci-summary.py"
    }
    rotate_secret() { compose run --rm --no-deps configure node tests/support/rotate-sandbox-secret.mjs "$@"; }
    credential_probe() { compose run --rm --no-deps test node tests/support/registry-credential-probe.mjs "$@"; }
    # A promotion that changes exactly the named credential.
    promote_changing() {
      local promoted
      local credential=$1
      promoted=$(registry_admin promote pds2) || return 1
      echo "$promoted"
      [[ "$promoted" == *"\"changes\":[\"$credential\"]"* ]] || { echo "code=UNEXPECTED_CHANGES expected=$credential" >&2; return 1; }
    }
    restart_pds2() {
      compose restart pds2
      compose up -d --wait pds2
    }
    registry_admin show pds2 activeRevision=1 lifecycle=enabled association=associated candidate=none
    rotation_phase seed
    # Outbound password: the PDS operator sets it on the PDS, the registry
    # stages it, and the account admin call then needs the new revision.
    rotate_secret outbound pds2
    registry_admin stage pds2 outbound
    restart_pds2
    promote_changing outbound
    registry_admin show pds2 activeRevision=2 lifecycle=enabled association=associated candidate=none
    credential_probe outbound pds2
    rotation_phase after-outbound
    # Inbound token: Entryway's stored verifier only. The reference PDS never
    # sends the token, so this does not prove inbound use by the PDS.
    echo 'inbound-rotation=proves-stored-verifier-only inbound-use-by-pds=unproven'
    rotate_secret inbound pds2
    registry_admin stage pds2 inbound
    restart_pds2
    # Let health settle after the restart before the probe.
    registry_admin wait-healthy pds2
    credential_probe inbound pds2 1 2 3 --expect staged
    promote_changing inbound
    registry_admin show pds2 activeRevision=3 lifecycle=enabled association=associated candidate=none
    credential_probe inbound pds2 1 2 3 --expect promoted
    revoked=$(registry_admin revoke-callback pds2 2) || exit 1
    echo "$revoked"
    [[ "$revoked" == *'"revoked":true'* ]] || { echo 'code=CALLBACK_NOT_REVOKED' >&2; exit 1; }
    credential_probe inbound pds2 1 2 3 --expect revoked
    # Keyring: a new active key, Entryway restarted with both keys, every
    # stored credential rewrapped, then restarted with only the new key.
    key_id=$(rotate_secret keyring-add | sed -n 's/^keyring active //p' | tr -d '\r')
    [[ "$key_id" =~ ^sandbox-[0-9]+$ ]] || { echo 'code=NEW_KEY_NOT_REPORTED' >&2; exit 1; }
    restart_entryway_observed
    assert_entryway_ready
    rewrapped=$(registry_admin rewrap "$key_id")
    echo "$rewrapped"
    [[ "$rewrapped" == *'"conflicts":0'* ]] || { echo 'code=REWRAP_CONFLICTS' >&2; exit 1; }
    referenced=
    for _ in $(seq 1 30); do
      referenced=$(registry_admin status)
      [[ "$referenced" == *"\"referencedKeyIds\":[\"$key_id\"]"* ]] && break
      sleep 1
    done
    echo "$referenced"
    [[ "$referenced" == *"\"referencedKeyIds\":[\"$key_id\"]"* ]] || { echo 'code=OLD_KEY_STILL_REFERENCED' >&2; exit 1; }
    rotate_secret keyring-retire sandbox
    restart_entryway_observed
    assert_entryway_ready
    credential_probe outbound pds1
    credential_probe outbound pds2
    rotation_phase after-keyring
    ;;
  registry-existing-pds)
    require_state
    require_fresh_project
    prepare_incoming_access
    existing_pds_tmp=$(mktemp -d "$sandbox/.registry-existing-pds.XXXXXX")
    chmod 700 "$existing_pds_tmp"
    mkdir -m 700 "$existing_pds_tmp/rotation-keys" "$existing_pds_tmp/exports" "$existing_pds_tmp/pds3-db" "$existing_pds_tmp/pds2-db"
    cleanup_existing_pds() {
      rm -rf -- "$existing_pds_tmp"
    }
    trap 'result=$?; cleanup_existing_pds || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    existing_gateway=$(node --input-type=module -e 'import {readFileSync} from "node:fs"; const access=JSON.parse(readFileSync(process.argv[1], "utf8")); console.log(access.network.httpsGatewayAddress)' "$sandbox/access.json")
    pds_image=$(node -p 'require(process.argv[1]).image' "$pds_release_record")
    pds_image_config=$(docker --context "$DOCKER_CONTEXT" image inspect "$pds_image" --format '{{json .Config}}')
    node --input-type=module - "$sandbox" "$existing_pds_tmp" "$existing_gateway" "$pds_image_config" <<'JS'
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [sandboxDir, tmpDir, gatewayIp, imageConfigJson] = process.argv.slice(2);
const pds3EnvText = readFileSync(join(sandboxDir, "state/pds3.env"), "utf8");
const match = /^PDS_ADMIN_PASSWORD=(?:'([^']*)'|"([^"]*)"|([^\s#]+))/m.exec(pds3EnvText);
const pds3AdminPassword = match?.[1] ?? match?.[2] ?? match?.[3];
if (!pds3AdminPassword) throw new Error("Missing PDS_ADMIN_PASSWORD in state/pds3.env");

const imageConfig = JSON.parse(imageConfigJson);
const entrypoint = Array.isArray(imageConfig.Entrypoint) ? imageConfig.Entrypoint : [];
const cmd = Array.isArray(imageConfig.Cmd) ? imageConfig.Cmd : [];

const pds2RotationKeyHex = randomBytes(32).toString("hex");
// pds3 is entered with a key that is NOT the PDS's own: Entryway then cannot sign
// for its accounts (verifyAlice), and the key fits none of them.
const pds3RotationKeyHex = randomBytes(32).toString("hex");
writeFileSync(join(tmpDir,"rotation-keys/pds2.onboard.key"),pds2RotationKeyHex,{mode:0o600});
writeFileSync(join(tmpDir,"rotation-keys/pds3.onboard.key"),pds3RotationKeyHex,{mode:0o600});
const pds2JwtSecret = randomBytes(32).toString("hex");
const pds2AdminPassword = randomBytes(24).toString("hex");
const pds3InboundToken = randomBytes(32).toString("base64url");
const pds2InboundToken = randomBytes(32).toString("base64url");

const pds2EnvLines = [
  "PDS_PORT=3000",
  "PDS_DATA_DIRECTORY=/data",
  "PDS_ACTOR_STORE_DIRECTORY=/data/actors",
  "PDS_BLOBSTORE_DISK_LOCATION=/data/blobs",
  "PDS_BLOBSTORE_DISK_TMP_LOCATION=/data/blob-tmp",
  "PDS_DEV_MODE=true",
  "PDS_DISABLE_SSRF_PROTECTION=true",
  "PDS_RATE_LIMITS_ENABLED=false",
  "PDS_INVITE_REQUIRED=false",
  "PDS_CRAWLERS=",
  "PDS_HOSTNAME=cluster2.atmosbox.test",
  "PDS_SERVICE_DID=did:web:cluster2.atmosbox.test",
  "PDS_DID_PLC_URL=https://plc.atmosbox.test",
  "PDS_SERVICE_HANDLE_DOMAINS=.cluster2.atmosbox.test",
  `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=${pds2RotationKeyHex}`,
  `PDS_JWT_SECRET=${pds2JwtSecret}`,
  `PDS_ADMIN_PASSWORD=${pds2AdminPassword}`,
  "PDS_EMAIL_SMTP_URL=smtp://mail-capture:2525",
  "PDS_EMAIL_FROM_ADDRESS=pds@atmosbox.test",
];

writeFileSync(join(tmpDir, "pds2-standalone.env"), `${pds2EnvLines.join("\n")}\n`, { mode: 0o600 });
writeFileSync(join(tmpDir, "pds3-entryway.env"), "", { mode: 0o600 });
writeFileSync(join(tmpDir, "pds2-entryway.env"), "", { mode: 0o600 });
writeFileSync(
  join(tmpDir, "registry-targets.json"),
  JSON.stringify({
    "https://pds3.atmosbox.test": [gatewayIp],
    "https://cluster2.atmosbox.test": [gatewayIp],
  }),
  { mode: 0o600 },
);
writeFileSync(
  join(tmpDir, "hosts-meta.json"),
  JSON.stringify({
    pds3: {
      hostId: "pds3",
      serviceDid: "did:web:pds3.atmosbox.test",
      url: "https://pds3.atmosbox.test",
      handleDomain: ".pds3.atmosbox.test",
      adminPassword: pds3AdminPassword,
      inboundToken: pds3InboundToken,
    },
    pds2: {
      hostId: "pds2",
      serviceDid: "did:web:cluster2.atmosbox.test",
      url: "https://cluster2.atmosbox.test",
      handleDomain: ".cluster2.atmosbox.test",
      adminPassword: pds2AdminPassword,
      inboundToken: pds2InboundToken,
    },
  }),
  { mode: 0o600 },
);

const overrideLines = [
  "services:",
  "  entryway:",
  "    environment:",
  "      STATE_DIRECTORY: /data/existing-pds",
  "      PDS_ROTATION_KEY_DIR: /run/rotation-keys",
  '      ENTRYWAY_TEST_CLIENT: "${EXISTING_PDS_TEST_CLIENT:-0}"',
  "      PDS_REGISTRY_TARGETS_FILE: /run/existing-pds/registry-targets.json",
  "      MAIL_SMTP_HOST: mail-capture",
  '      MAIL_SMTP_PORT: "2525"',
  "    volumes:",
  `      - ${JSON.stringify(`${tmpDir}/rotation-keys:/run/rotation-keys:ro`)}`,
  `      - ${JSON.stringify(`${tmpDir}/registry-targets.json:/run/existing-pds/registry-targets.json:ro`)}`,
  "  pds3:",
  "    env_file:",
  `      - ${JSON.stringify(join(sandboxDir, "state/pds3.env"))}`,
  `      - ${JSON.stringify(join(tmpDir, "pds3-entryway.env"))}`,
  "  pds2:",
  `    entrypoint: ${JSON.stringify(entrypoint)}`,
  `    command: ${JSON.stringify(cmd)}`,
  "    env_file:",
  `      - ${JSON.stringify(join(sandboxDir, "state/apps/hypercerts-entryway/pds2.env"))}`,
  `      - ${JSON.stringify(join(tmpDir, "pds2-standalone.env"))}`,
  `      - ${JSON.stringify(join(tmpDir, "pds2-entryway.env"))}`,
];
writeFileSync(join(tmpDir, "override.yaml"), `${overrideLines.join("\n")}\n`, { mode: 0o600 });
JS
    existing_compose() {
      docker --context "$DOCKER_CONTEXT" compose --project-name "$project" \
        -f "$sandbox/compose.yaml" \
        -f "$root/tests/atmosphere/stacks/incoming-source-mail.yaml" \
        -f "$existing_pds_tmp/override.yaml" \
        "$@"
    }
    run_existing_browser() {
      local phase=$1
      existing_compose run --rm --no-deps \
        --volume "$existing_pds_tmp:/run/existing-pds" \
        -e EXISTING_PDS_STATE_DIR=/run/existing-pds \
        -e "EXISTING_PDS_PHASE=$phase" \
        browser node tests/atmosphere/registry-existing-pds.mjs
    }
    run_existing_import() {
      local host_id=$1 out_file=$2
      shift 2
      existing_compose run --rm --no-deps \
        --volume "$existing_pds_tmp:/run/existing-pds:ro" \
        test sh -c 'export ADMIN_PASSWORD; ADMIN_PASSWORD=$(node -e "process.stdout.write(JSON.parse(require(\"node:fs\").readFileSync(\"/config/config.json\",\"utf8\")).adminPassword)"); exec node scripts/import-pds-accounts.mjs "$@"' \
        _ \
        --entryway-url https://entryway.atmosbox.test \
        --host-id "$host_id" \
        --revision 1 \
        --file "/run/existing-pds/exports/${host_id}-export.json" \
        --admin-password-env ADMIN_PASSWORD \
        "$@" > "$out_file"
      chmod 600 "$out_file"
    }

    compose stop source-fixture pds3 pds2 entryway
    existing_compose run --rm --no-deps --entrypoint sh pds3 -c 'rm -rf /data/* /data/.[!.]* 2>/dev/null || true; mkdir -p /data/actors /data/blobs'
    existing_compose run --rm --no-deps --entrypoint sh pds2 -c 'rm -rf /data/* /data/.[!.]* 2>/dev/null || true; mkdir -p /data/actors /data/blobs'
    existing_compose run --rm --no-deps --entrypoint sh entryway -c 'rm -rf /data/existing-pds'

    existing_compose up -d --no-deps --force-recreate --wait pds3 pds2
    verify_pds_release_running
    run_existing_browser seed-pds

    existing_compose stop pds3 pds2
    for svc in pds3 pds2; do
      docker --context "$DOCKER_CONTEXT" cp "${project}-${svc}-1:/data/account.sqlite" "$existing_pds_tmp/${svc}-db/account.sqlite"
      docker --context "$DOCKER_CONTEXT" cp "${project}-${svc}-1:/data/account.sqlite-wal" "$existing_pds_tmp/${svc}-db/account.sqlite-wal" 2>/dev/null || true
      docker --context "$DOCKER_CONTEXT" cp "${project}-${svc}-1:/data/account.sqlite-shm" "$existing_pds_tmp/${svc}-db/account.sqlite-shm" 2>/dev/null || true
      chmod 600 "$existing_pds_tmp/${svc}-db"/account.sqlite*
    done
    existing_compose run --rm --no-deps \
      --volume "$existing_pds_tmp:/run/existing-pds" \
      test node scripts/export-pds-accounts.mjs \
      --sqlite /run/existing-pds/pds3-db/account.sqlite \
      --service-did did:web:pds3.atmosbox.test \
      --public-url https://pds3.atmosbox.test \
      --out /run/existing-pds/exports/pds3-export.json \
      --include-passwords \
      --include-app-passwords > "$existing_pds_tmp/exports/pds3-export-stdout.json"
    existing_compose run --rm --no-deps \
      --volume "$existing_pds_tmp:/run/existing-pds" \
      test node scripts/export-pds-accounts.mjs \
      --sqlite /run/existing-pds/pds2-db/account.sqlite \
      --service-did did:web:cluster2.atmosbox.test \
      --public-url https://cluster2.atmosbox.test \
      --out /run/existing-pds/exports/pds2-export.json \
      --include-passwords \
      --include-app-passwords > "$existing_pds_tmp/exports/pds2-export-stdout.json"
    chmod 600 "$existing_pds_tmp/exports/pds3-export-stdout.json" "$existing_pds_tmp/exports/pds2-export-stdout.json"

    EXISTING_PDS_TEST_CLIENT=0 existing_compose up -d --no-deps --force-recreate --wait entryway
    assert_entryway_ready
    run_existing_browser read-trust

    node --input-type=module - "$existing_pds_tmp" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [tmpDir] = process.argv.slice(2);
const trust = JSON.parse(readFileSync(join(tmpDir, "trust.json"), "utf8"));
const meta = JSON.parse(readFileSync(join(tmpDir, "hosts-meta.json"), "utf8"));
for (const host of ["pds3", "pds2"]) {
  const lines = [
    "PDS_ENTRYWAY_URL=https://entryway.atmosbox.test",
    "PDS_ENTRYWAY_DID=did:web:entryway.atmosbox.test",
    `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX=${trust.jwtPublicKeyHex}`,
    `PDS_ENTRYWAY_PLC_ROTATION_KEY=${trust.plcRotationKeyDid}`,
    `PDS_ENTRYWAY_ADMIN_TOKEN=${meta[host].inboundToken}`,
  ];
  writeFileSync(join(tmpDir, `${host}-entryway.env`), `${lines.join("\n")}\n`, { mode: 0o600 });
}
JS

    existing_compose up -d --no-deps --force-recreate --wait pds3 pds2
    run_existing_browser onboard-stage

    run_existing_import pds3 "$existing_pds_tmp/exports/pds3-dry-run.json" --dry-run
    run_existing_browser assert-dry-run

    run_existing_import pds3 "$existing_pds_tmp/exports/pds3-import.json" --batch-size 2
    run_existing_browser assert-pds3-import
    # A second run of the finished import must not import again: the start
    # replays the completed session and the importer sends no batches.
    run_existing_import pds3 "$existing_pds_tmp/exports/pds3-rerun.json" --batch-size 2
    run_existing_browser assert-pds3-replay

    run_existing_browser activate

    EXISTING_PDS_TEST_CLIENT=1 existing_compose up -d --no-deps --force-recreate --wait entryway
    assert_entryway_ready
    run_existing_browser onboard-pds2

    run_existing_import pds2 "$existing_pds_tmp/exports/pds2-import.json" --trust-unconfirmed-emails
    # Restart Entryway so the synthetic OAuth test client loads pds2 into pdsOrigins.
    EXISTING_PDS_TEST_CLIENT=1 existing_compose up -d --no-deps --force-recreate --wait entryway
    assert_entryway_ready
    run_existing_browser verify
    ;;
  contracts)
    require_state
    # Serve the TXT records that the own-domain handle contract needs.
    OWN_DOMAIN_ZONE="$root/tests/atmosphere/own-domain.server" compose -f "$root/tests/atmosphere/stacks/own-domain.yaml" up -d --no-deps --force-recreate --wait --wait-timeout 60 dns
    compose run --rm --no-deps test node tests/support/smtp-tls-relay.mjs
    compose run --rm --no-deps test node tests/support/smtp-data-faults.mjs
    compose run --rm --no-deps test node tests/support/run-contracts.mjs --live 2>&1 | tee "$artifacts/contracts.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  database-contracts|database-dialects)
    require_state
    # The suites share no state: SQLite uses in-memory databases in its own
    # container, PostgreSQL gives each test a private database cloned from one
    # migrated template, and each writes distinct report files. Output goes to
    # per-backend logs so the two runs cannot interleave; summaries print after
    # both finish.
    printf "Database domain=%s backends=sqlite,postgresql\n" "${DATABASE_DOMAIN:-all}"
    pids=()
    runner_env=()
    if [[ -n "${DATABASE_CONTRACT_CONCURRENCY:-}" ]]; then
      runner_env=(-e "DATABASE_CONTRACT_CONCURRENCY=$DATABASE_CONTRACT_CONCURRENCY")
    fi
    if [[ -n "${DATABASE_CONTRACT_TEST_TIMEOUT_MS:-}" ]]; then
      runner_env+=(-e "DATABASE_CONTRACT_TEST_TIMEOUT_MS=$DATABASE_CONTRACT_TEST_TIMEOUT_MS")
    fi
    read -r -a backends <<< "${DATABASE_BACKENDS:-sqlite postgresql}"
    # The PostgreSQL contracts need a correct database, not the sandbox's
    # durable one (`database-profile` still uses that). They run against the
    # disposable tmpfs server that `npm run test:pg` starts, joined to the
    # sandbox network so the test container can reach it. The name carries this
    # invocation's process ID, so overlapping passes never share or remove
    # each other's server.
    contract_postgres="$project-contract-postgres-$$"
    # The test container reaches it by a short network alias: a long project
    # name makes the container name exceed the 63-character DNS label limit.
    contract_postgres_host="contract-postgres-$$"
    if [[ " ${backends[*]} " == *' postgresql '* ]]; then
      source "$root/tests/support/local-postgres.sh"
      sandbox_network=$(docker --context "$DOCKER_CONTEXT" network ls --quiet --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.network=atmosinabox)
      [[ -n "$sandbox_network" && "$sandbox_network" != *$'\n'* ]] || { echo "Expected one sandbox network for project $project" >&2; exit 1; }
      exit_on_signals
      trap 'result=$?; local_postgres_stop "$contract_postgres"; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
      local_postgres_stop "$contract_postgres"
      local_postgres_start "$contract_postgres" '*' --network "$sandbox_network" --network-alias "$contract_postgres_host"
      local_postgres_wait "$contract_postgres"
    fi
    for backend in "${backends[@]}"; do
      (
        result=0
        compose run --rm --no-deps "${runner_env[@]}" -e "DATABASE_DOMAIN=${DATABASE_DOMAIN:-}" -e "CONTRACT_DATABASE_BACKEND=$backend" -e "CONTRACT_DATABASE_URL=postgresql://authority_owner@$contract_postgres_host/account_authority" test node tests/support/run-database-contracts.mjs > "$artifacts/database-${DATABASE_DOMAIN:-all}-$backend.log" 2>&1 || result=$?
        printf '%s\n' "$result" > "$artifacts/database-${DATABASE_DOMAIN:-all}-$backend.exit"
        exit "$result"
      ) &
      pids+=("$!")
    done
    failed=0
    for i in "${!backends[@]}"; do
      backend=${backends[$i]}
      result=0
      wait "${pids[$i]}" || result=$?
      python3 "$root/scripts/ci-summary.py" < "$artifacts/database-${DATABASE_DOMAIN:-all}-$backend.log" || true
      echo "Database domain=${DATABASE_DOMAIN:-all} backend=$backend exit=$result"
      (( result == 0 )) || failed=$result
    done
    if [[ -n "${sandbox_network:-}" ]]; then
      local_postgres_stop "$contract_postgres"
      local_postgres_assert_removed "$contract_postgres" || failed=1
    fi
    (( failed == 0 )) || exit "$failed"
    if [[ "$command" == database-contracts ]]; then
      echo 'Database standalone PostgreSQL profile: running'
      bash "$root/tests/support/run-postgresql-profile.sh"
      echo 'Database standalone PostgreSQL profile: passed'
    else
      echo 'Database standalone PostgreSQL profile: skipped (database-dialects)'
    fi
    ;;
  registry-bootstrap|registry-operator|registry-stock-check)
    require_state
    [[ "$project" != hypercerts-entryway ]] || { echo 'Use a dedicated sandbox project for registry bootstrap' >&2; exit 2; }
    prepare_incoming_access
    bash "$root/tests/support/run-registry-bootstrap.sh" "${command#registry-}"
    ;;
  registry-skew)
    # CI job registry-skew and local acceptance: configuration skew between two
    # serving nodes on an isolated PostgreSQL authority inside this sandbox.
    require_state
    [[ "$project" != hypercerts-entryway ]] || { echo 'Use a dedicated sandbox project for the registry skew gate' >&2; exit 2; }
    prepare_incoming_access
    bash "$root/tests/support/run-registry-bootstrap.sh" skew
    ;;
  resilience-profiles)
    bash "$root/tests/support/run-resilience-profiles.sh"
    ;;
  database-profile)
    bash "$root/tests/support/run-postgresql-profile.sh"
    ;;
  browser)
    require_state
    prepare_incoming_access
    browser 2>&1 | tee "$artifacts/browser.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  spaces-qualification)
    require_state
    prepare_incoming_access
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e SPACES_QUALIFICATION=1 browser node --test tests/contracts/spaces-qualification.test.mjs 2>&1 | tee "$artifacts/spaces-qualification.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  spaces-upgrade-drill)
    exec "$root/tests/local.sh" fresh-group spaces-upgrade-drill
    ;;
  _spaces-upgrade-drill-run)
    require_state
    require_fresh_project
    drill_tmp=$(mktemp -d "$sandbox/.spaces-upgrade-drill.XXXXXX")
    chmod 700 "$drill_tmp"
    trap 'result=$?; rm -rf -- "$drill_tmp" || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    drill_compose() { docker --context "$DOCKER_CONTEXT" compose --project-name "$project" -f "$sandbox/compose.yaml" -f "$root/tests/atmosphere/stacks/incoming-source-mail.yaml" -f "$drill_tmp/drill-override.yaml" "$@"; }
    write_drill_override() {
      printf 'services:\n  pds1:\n    environment:\n      PDS_SPACES_MIGRATION: %s\n      PDS_SPACES_MIGRATION_JITTER_WINDOW_MS: "0"\n  entryway:\n    environment:\n      SPACES_MIGRATION_PUBLISH_ENABLED: "%s"\n      SPACES_MIGRATION_JITTER_WINDOW_MS: "0"\n      SPACES_MIGRATION_PUBLISH_INTERVAL_MS: "200"\n' "$1" "$2" > "$drill_tmp/drill-override.yaml"
      chmod 600 "$drill_tmp/drill-override.yaml"
    }
    restart_drill_service() {
      local svc=$1 before after
      before=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "$(compose ps -q "$svc")")
      drill_compose up -d --wait --no-deps --no-build --pull never --force-recreate "$svc"
      after=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "$(compose ps -q "$svc")")
      [[ -n "$after" && "$after" != "$before" ]] || { echo "code=RESTART_NOT_OBSERVED service=$svc" >&2; exit 1; }
      if [[ "$svc" == pds1 ]]; then verify_pds_release_running; else assert_entryway_ready; fi
    }
    run_drill_phase() {
      drill_compose run --rm --no-deps --volume "$drill_tmp:/run/spaces-upgrade-drill" -e SPACES_UPGRADE_DRILL_LIVE=1 -e "SPACES_UPGRADE_DRILL_PHASE=$1" -e SPACES_UPGRADE_STATE_DIR=/run/spaces-upgrade-drill test node --test tests/contracts/spaces-upgrade-drill.test.mjs 2>&1 | tee -a "$artifacts/spaces-upgrade-drill.log" | python3 "$root/scripts/ci-summary.py"
    }
    write_drill_override disabled false && restart_drill_service pds1 && restart_drill_service entryway && run_drill_phase seed-disabled
    write_drill_override enabled false && restart_drill_service pds1 && run_drill_phase observe-enabled
    write_drill_override enabled true && restart_drill_service entryway && run_drill_phase drain-and-converge
    write_drill_override complete true && restart_drill_service pds1 && run_drill_phase verify-complete
    ;;
  incoming-public-mechanisms|incoming-arrival-live)
    require_state
    prepare_incoming_access
    suite=incoming-public-mechanisms
    if [[ "$command" == incoming-arrival-live ]]; then suite=incoming-arrival-live; fi
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e INCOMING_PUBLIC_MECHANISMS=1 browser node --test "tests/contracts/$suite.test.mjs"
    if [[ "$command" == incoming-arrival-live ]]; then
      # The disposable dispatcher exited above; stop both owned target workers
      # before permitting observation of either uncertain applied effect.
      compose stop pds1 pds2
      compose up -d --wait pds1 pds2
      compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e INCOMING_PUBLIC_MECHANISMS=1 -e INCOMING_RECOVERY=1 -e INCOMING_DISPATCHER_EXIT_REFERENCE=owned-dispatcher-container-exited-0-and-removed -e INCOMING_UPSTREAM_DRAIN_REFERENCE=owned-pds1-pds2-stopped-then-healthy browser node --test --test-name-pattern='stock applied' tests/contracts/incoming-arrival-live.test.mjs
    fi
    ;;
  incoming-public-journey|incoming-public-shapes)
    require_state
    prepare_incoming_access
    selection=INCOMING_PUBLIC_JOURNEY
    if [[ "$command" == incoming-public-shapes ]]; then selection=INCOMING_PUBLIC_SHAPES; fi
    # The public browser/API journey: one Playwright spec, selected explicitly
    # because it needs this project's access projection and mail capture.
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e "$selection=1" browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/$command.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  account-lifecycle-two-node)
    require_state
    [[ "${DATABASE_BACKEND:-}" == postgresql && "${DEPLOYMENT_MODE:-}" == multi-node && "${ENTRYWAY_PROFILE_NODE_COUNT:-}" == 2 && -n "${DATABASE_URL:-}" ]] \
      || { echo 'account-lifecycle-two-node needs the two-node PostgreSQL profile; run ./tests/local.sh fresh-group account-lifecycle-two-node' >&2; exit 2; }
    compose run --rm --no-deps -e ACCOUNT_LIFECYCLE_TWO_NODE=1 browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/account-lifecycle-two-node.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  rolling-restart-two-node)
    require_state
    # CI job rolling-restart and local acceptance: sign-in, authorization and
    # refresh in flight across a staggered restart of both nodes, with a request
    # loop through the shipped ingress. Needs the two-node PostgreSQL profile.
    [[ "${DATABASE_BACKEND:-}" == postgresql && "${DEPLOYMENT_MODE:-}" == multi-node && "${ENTRYWAY_PROFILE_NODE_COUNT:-}" == 2 && -n "${DATABASE_URL:-}" ]] \
      || { echo 'rolling-restart-two-node needs the two-node PostgreSQL profile; run ./tests/local.sh fresh-group rolling-restart-two-node' >&2; exit 2; }
    rolling_image="$project-shipped-ingress:local"
    rolling_ingress() { compose -f "$root/tests/atmosphere/stacks/entryway-profile-shipped-ingress.yaml" "$@"; }
    loop_pid='' browser_pid=''
    rolling_cleanup() {
      local status=$1
      : > "$artifacts/rolling-restart-stop"
      [[ -z "$browser_pid" ]] || kill "$browser_pid" 2>/dev/null || true
      [[ -z "$loop_pid" ]] || kill "$loop_pid" 2>/dev/null || true
      wait 2>/dev/null || true
      # The browser and loop output goes to files; print it on every exit path
      # so a failed run shows its cause in the console.
      [[ ! -s "$artifacts/rolling-restart-two-node.log" ]] || python3 "$root/scripts/ci-summary.py" < "$artifacts/rolling-restart-two-node.log" || true
      (( status == 0 )) || [[ ! -s "$artifacts/rolling-restart-loop.log" ]] || cat "$artifacts/rolling-restart-loop.log" >&2
      rolling_ingress rm --force --stop shipped-ingress >/dev/null 2>&1 || true
      docker --context "$DOCKER_CONTEXT" image rm --force "$rolling_image" >/dev/null 2>&1 || true
    }
    trap 'result=$?; rolling_cleanup "$result"; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    rm -f "$artifacts"/rolling-restart-*
    docker --context "$DOCKER_CONTEXT" build --quiet --file "$root/ingress/Dockerfile" --tag "$rolling_image" "$root" >/dev/null
    rolling_ingress up -d --no-deps shipped-ingress
    compose run --rm --no-deps test node tests/support/rolling-restart-loop.mjs > "$artifacts/rolling-restart-loop.log" 2>&1 &
    loop_pid=$!
    compose run --rm --no-deps -e ROLLING_RESTART_TWO_NODE=1 browser npx --no-install playwright test --config tests/playwright.config.mjs > "$artifacts/rolling-restart-two-node.log" 2>&1 &
    browser_pid=$!
    # The browser run asks for each restart with a marker file and waits for
    # the answer; a run that ends first is a failure.
    rolling_marker() {
      local name=$1 deadline=$((SECONDS + 300))
      until [[ -f "$artifacts/$name" ]]; do
        kill -0 "$browser_pid" 2>/dev/null || { echo "The browser run ended before $name" >&2; return 1; }
        (( SECONDS < deadline )) || { echo "Missing marker $name" >&2; return 1; }
        sleep .2
      done
    }
    roll_node() {
      local node=$1 label=$2 id before after
      rolling_marker "rolling-restart-$label-requested.json" || return 1
      id=$(compose ps --quiet "$node") || return 1
      [[ -n "$id" && "$id" != *$'\n'* ]] || { echo "Expected exactly one $node container" >&2; return 1; }
      before=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "$id") || return 1
      printf '{"name":"%s-stop","t":%s}\n' "$label" "$(date +%s%3N)" >> "$artifacts/rolling-restart-triggers.jsonl"
      compose restart "$node" || return 1
      compose up -d --wait "$node" || return 1
      after=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "$id") || return 1
      [[ -n "$before" && "$after" != "$before" ]] || { echo 'code=RESTART_NOT_OBSERVED' >&2; return 1; }
      wait_profile_ingress_ready || return 1
      printf '{"name":"%s-ready","t":%s}\n' "$label" "$(date +%s%3N)" >> "$artifacts/rolling-restart-triggers.jsonl"
      printf '{}\n' > "$artifacts/rolling-restart-$label-done.json"
      echo "rolling-restart node=$node status=restarted"
    }
    roll_node entryway first
    roll_node entryway-replica second
    browser_status=0
    wait "$browser_pid" || browser_status=$?
    browser_pid=''
    (( browser_status == 0 )) || exit "$browser_status"
    : > "$artifacts/rolling-restart-stop"
    wait "$loop_pid"
    loop_pid=''
    compose run --rm --no-deps test node tests/support/rolling-restart-verdict.mjs
    ;;
  cross-entry-managed-first)
    require_state
    prepare_incoming_access
    bash "$root/tests/support/run-managed-create-barrier.sh" "$root" "$sandbox" "$project" \
      env CROSS_ENTRY_MANAGED_FIRST=1 INCOMING_ACCESS_PATH=/run/incoming-access.json "INCOMING_PROJECT=$project" \
      npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/cross-entry-managed-first.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  cross-entry-incoming-first)
    require_state
    [[ "${DATABASE_BACKEND:-}" == postgresql && "${DEPLOYMENT_MODE:-}" == multi-node && "${ENTRYWAY_PROFILE_NODE_COUNT:-}" == 2 && -n "${DATABASE_URL:-}" ]] || { echo 'cross-entry-incoming-first needs the two-node PostgreSQL profile' >&2; exit 2; }
    prepare_incoming_access
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e CROSS_ENTRY_INCOMING_FIRST=1 browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/cross-entry-incoming-first.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  registry-placement-two-node)
    require_state
    # Local acceptance, not a CI gate. Needs the two-node PostgreSQL profile,
    # which fresh-group exports before prepare and up.
    [[ "${DATABASE_BACKEND:-}" == postgresql && "${DEPLOYMENT_MODE:-}" == multi-node && "${ENTRYWAY_PROFILE_NODE_COUNT:-}" == 2 && -n "${DATABASE_URL:-}" ]] \
      || { echo 'registry-placement-two-node needs the two-node PostgreSQL profile; run ./tests/local.sh fresh-group registry-placement-two-node' >&2; exit 2; }
    prepare_incoming_access
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e REGISTRY_PLACEMENT_TWO_NODE=1 browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/registry-placement-two-node.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  incoming-two-node)
    require_state
    # One-off evidence, not a CI gate. The deployment must already be the
    # two-node PostgreSQL profile, prepared and started with these settings
    # (fresh-group exports them); the spec also requires two ready nodes.
    [[ "${DATABASE_BACKEND:-}" == postgresql && "${DEPLOYMENT_MODE:-}" == multi-node && "${ENTRYWAY_PROFILE_NODE_COUNT:-}" == 2 && -n "${DATABASE_URL:-}" ]] \
      || { echo 'incoming-two-node needs the two-node PostgreSQL profile; run ./tests/local.sh fresh-group incoming-two-node' >&2; exit 2; }
    prepare_incoming_access
    # The journey runs once per node order, as two Playwright projects.
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e INCOMING_TWO_NODE=1 browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/incoming-two-node.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  incoming-public-failures)
    require_state
    prepare_incoming_access
    # Specs run inside the browser container and cannot restart services, so
    # the restart case runs as two browser phases with an Entryway restart in
    # between. Its cross-phase state (source session, arrival code) is one file
    # in a private directory outside the artifact directory, removed whatever
    # the outcome.
    failure_state=$(mktemp -d "$sandbox/.incoming-failures.XXXXXX")
    trap 'result=$?; rm -rf -- "$failure_state" || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    exit_on_signals
    failures() {
      local phase=$1
      printf 'failure-phase=%s status=started\n' "$phase"
      compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" --volume "$failure_state:/run/incoming-failures" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e INCOMING_PUBLIC_FAILURES=1 -e "INCOMING_FAILURES_PHASE=$phase" -e INCOMING_FAILURES_STATE=/run/incoming-failures/restart.json browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/incoming-public-failures-$phase.log" | python3 "$root/scripts/ci-summary.py"
    }
    # The one Entryway container's start time, to prove the restart happened.
    entryway_started() {
      local id
      id=$(compose ps --quiet entryway) || return 1
      [[ -n "$id" && "$id" != *$'\n'* ]] || { echo 'Expected exactly one Entryway container' >&2; return 1; }
      docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "$id"
    }
    # The restart halves run apart from the other cases and run even when a
    # case fails; after-restart needs a passing before-restart. The command
    # fails if any phase does.
    cases=0
    failures cases || cases=$?
    failures before-restart
    started=$(entryway_started)
    compose restart entryway
    compose up -d --wait entryway
    restarted=$(entryway_started)
    [[ -n "$started" && -n "$restarted" && "$restarted" != "$started" ]] || { echo 'code=RESTART_NOT_OBSERVED' >&2; exit 1; }
    echo 'entryway-restart=observed'
    failures after-restart
    (( cases == 0 )) || exit "$cases"
    ;;
  incoming-goat-journey)
    require_state
    prepare_incoming_access
    # Build the patched public goat CLI from its pinned commit (tests/support/goat)
    # and mount only the static binary; the browser container's sandbox CA keeps
    # TLS verification on.
    goat_dir="$sandbox/goat-client"
    mkdir -p "$goat_dir"
    docker --context "$DOCKER_CONTEXT" build --quiet --output "type=local,dest=$goat_dir" "$root/tests/support/goat"
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" --volume "$goat_dir/goat:/usr/local/bin/goat:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e INCOMING_GOAT_JOURNEY=1 browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/incoming-goat-journey.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  incoming-moover-journey)
    require_state
    prepare_incoming_access
    # The PDS MOOver web UI, built from its pinned commit (tests/support/pds-moover)
    # and served at its own sandbox route, so the source PDS can fetch its OAuth
    # client metadata over the sandbox CA. Started on demand by its profile.
    moover_url=$(node --input-type=module - "$root/tests/sandbox.json" "$root/tests/atmosphere/stacks/hypercerts-entryway.definition.json" <<'JS'
import { readFileSync } from 'node:fs'
const [, definition] = process.argv.slice(2).map(path => JSON.parse(readFileSync(path, 'utf8')))
const matches = definition.routes.filter(item => item.id === 'moover' && item.service === 'pds-moover')
// The stock PDS authorization server refuses client IDs on local TLDs such as .test.
if (matches.length !== 1 || !matches[0].hostname?.endsWith('.atmosbox.internal') || matches[0].host) throw new Error('Invalid configured moover route')
console.log(`https://${matches[0].hostname}`)
JS
    )
    # Remove the profiled container whatever the outcome of the run.
    trap 'result=$?; remove_moover || (( result )) || result=1; printf "phase=%s status=finished exit=%s\n" "$command" "$result"; exit "$result"' EXIT
    compose --profile moover up -d --build --wait --no-deps pds-moover
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e "MOOVER_URL=$moover_url" -e INCOMING_MOOVER_JOURNEY=1 browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/incoming-moover-journey.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  migration|migration-empty)
    require_state
    exec 9> "$artifacts/migration.lock"
    flock -n 9 || { echo 'Another migration flow is running' >&2; exit 2; }
    if [[ "$command" == migration-empty ]]; then
      migration_command prepare --empty
    else
      migration_command prepare
    fi
    compose exec -T entryway node -e "const r=require('/app/artifacts/external-migration.json');if(r.phase!=='prepared'){console.error('This fixture is not fresh; use reverify for completed state or migration-resume for a reviewed interruption.');process.exit(2)}"
    external_browser prepare
    migration_command run --stop-at=authority-handed-off
    compose restart entryway
    compose up -d --wait entryway
    migration_command run --stop-at=repo-imported
    compose restart entryway
    compose up -d --wait entryway
    migration_command run
    migration_command verify
    external_browser complete
    ;;
  migration-resume)
    require_state
    exec 9> "$artifacts/migration.lock"
    flock -n 9 || exit 2
    external_browser prepare
    migration_command run
    migration_command verify
    external_browser complete
    ;;
  resilience)
    require_state
    exec 9> "$artifacts/migration.lock"
    flock -n 9 || { echo 'A migration flow is active; resilience must run alone' >&2; exit 2; }
    node "$root/tests/support/resilience.mjs" --run
    ;;
  reverify)
    require_state
    migration_command reverify
    external_browser complete
    ;;
  interop-profile)
    require_state
    # This child owns the shared lock; all never holds a parent lock here.
    source "$root/tests/support/operational-common.sh"
    record_candidate interop-profile
    compose exec -T entryway node tests/support/interop-profile-probe.mjs > "$artifacts/interop-profile.json"
    ;;
  interop-acceptance)
    require_state
    # Profile exits 0 when the moderation route exists; record and assert that.
    profile_status=0
    "$root/tests/local.sh" interop-profile || profile_status=$?
    printf '%s\n' "$profile_status" > "$artifacts/interop-profile-exit.txt"
    compose run --rm --no-deps test node tests/support/assert-interop-profile.mjs /app/artifacts/interop-profile.json "$profile_status" /app/artifacts/interop-profile-acceptance.json
    ;;
  plc-recovery|process-crash|managed-recovery|authority-drills)
    require_state
    bash "$root/tests/support/run-$command.sh"
    ;;
  all)
    "$root/tests/local.sh" prepare
    "$root/tests/local.sh" up
    "$root/tests/local.sh" browser
    "$root/tests/local.sh" contracts
    "$root/tests/local.sh" migration
    "$root/tests/local.sh" interop-acceptance
    "$root/tests/local.sh" plc-recovery
    "$root/tests/local.sh" process-crash
    "$root/tests/local.sh" managed-recovery
    "$root/tests/local.sh" authority-drills
    "$root/tests/local.sh" resilience
    ;;
  down)
    require_state
    remove_moover
    aiab_cmd down
    # Profiled services (database, moover) survive a plain down. No --volumes: down retains state.
    compose --profile '*' down
    assert_project_empty "$project"
    ;;
  status)
    require_state
    aiab_cmd status
    ;;
  *)
    echo 'Usage: ./tests/local.sh fresh|fresh-group <steps...>|prepare|up|snapshot-capture|snapshot-restore|transfer-history|incoming-before-signed-submit|incoming-after-signed-publication|incoming-stock|managed-create-barrier -- <browser driver command...>|registry-enroll|registry-skew|browser|incoming-late-cutover|public-return-roundtrip|registry-placement|registry-mode-change|registry-rotation|registry-placement-two-node|registry-drain|registry-drain-cancel|registry-existing-pds|incoming-mode-change|incoming-staged-drain|incoming-public-mechanisms|spaces-qualification|spaces-upgrade-drill|incoming-public-journey|incoming-public-shapes|incoming-public-failures|incoming-two-node|cross-entry-incoming-first|cross-entry-managed-first|account-lifecycle-two-node|rolling-restart-two-node|incoming-goat-journey|incoming-moover-journey|contracts|database-contracts|database-profile|resilience-profiles|migration|migration-empty|migration-resume|reverify|interop-profile|interop-acceptance|plc-recovery|process-crash|managed-recovery|authority-drills|resilience|all|status|down'
    echo 'all requires a fresh project fixture; down retains state and volumes. No implicit reset.'
    ;;
esac

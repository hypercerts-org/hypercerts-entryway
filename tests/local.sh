#!/usr/bin/env bash
# Only this project's sandbox is controlled; application execution stays in containers.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
sandbox=${SANDBOX_CHECKOUT:-"$root/tests/.runtime/atmosphereinabox"}
project=${SANDBOX_PROJECT:-hypercerts-entryway}
artifacts=${ACCEPTANCE_REPORT_DIR:-"$root/tests/artifacts"}
export SANDBOX_CHECKOUT="$sandbox" SANDBOX_PROJECT="$project" ACCEPTANCE_REPORT_DIR="$artifacts"
[[ "$project" =~ ^hypercerts-entryway(-[a-z0-9_-]+)?$ ]] || { echo "Invalid Entryway project name" >&2; exit 2; }
command=${1:-help}
# Exit with the conventional status of the signal; the EXIT trap does the cleanup.
exit_on_signals() {
  trap 'exit 130' INT
  trap 'exit 143' TERM
}
# Reject invalid selectors before Docker or sandbox provisioning.
if [[ ${DATABASE_DOMAIN+x} ]]; then
  node "$root/tests/support/database-domains.mjs" --validate "$DATABASE_DOMAIN"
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
  fresh|fresh-group|prepare|up|registry-enroll|_incoming-late-cutover-run|_incoming-mode-change-run|contracts|database-contracts|database-dialects|registry-bootstrap|registry-operator|registry-stock-check|resilience-profiles|database-profile|browser|incoming-late-cutover|registry-placement|registry-mode-change|registry-rotation|registry-placement-two-node|incoming-mode-change|incoming-public-mechanisms|incoming-public-journey|incoming-public-shapes|incoming-public-failures|incoming-two-node|account-lifecycle-two-node|incoming-goat-journey|incoming-moover-journey|incoming-arrival-live|migration|migration-resume|resilience|reverify|interop-profile|interop-acceptance|plc-recovery|process-crash|managed-recovery|authority-drills|all|down|status|help) ;;
  *) echo 'code=UNKNOWN_PHASE'; exit 2 ;;
esac
printf 'phase=%s status=started\n' "$command"
trap 'result=$?; printf "phase=%s status=finished exit=%s\n" "$command" "$result"' EXIT
source "$root/tests/support/rootless-docker.sh"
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
  deno task sandbox access --json > "$sandbox/access.json"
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
case "$command" in
  fresh)
    # Each group gets its own sandbox, so groups run in parallel without sharing
    # state. Steps inside a group stay sequential because later steps read state
    # earlier steps created (contracts and resilience read browser-made accounts)
    # or stop and restart shared containers.
    run_id="hypercerts-entryway-$(date +%s)-$$"
    report_root="$root/tests/artifacts/$run_id"
    mkdir -p "$report_root" "$root/tests/.runtime"
    pids=() names=()
    # setsid gives each group its own process group, so cancellation reaches the
    # step a group is running, not only the group shell waiting on it.
    start_group() {
      local name=$1; shift
      SANDBOX_PROJECT="$run_id-$name" ACCEPTANCE_REPORT_DIR="$report_root/$name" \
        setsid "$root/tests/local.sh" fresh-group "$@" > "$report_root/$name.log" 2>&1 &
      pids+=("$!") names+=("$name")
      echo "Started $name (log: $report_root/$name.log)"
    }
    stop_groups() {
      local pid
      for pid in "${pids[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
      wait
    }
    trap 'stop_groups; exit 130' INT
    trap 'stop_groups; exit 143' TERM
    start_group incoming incoming-public-journey incoming-public-failures
    start_group journeys browser contracts resilience
    start_group migration migration interop-acceptance
    start_group registry registry-placement registry-mode-change registry-rotation
    start_group faults plc-recovery process-crash managed-recovery authority-drills
    result=0
    for i in "${!pids[@]}"; do
      status=0
      wait "${pids[$i]}" || status=$?
      echo "${names[$i]}: exit $status"
      (( status == 0 )) || result=1
    done
    echo "Run exit: $result; reports: $report_root"
    exit "$result"
    ;;
  fresh-group)
    # One disposable sandbox running the given steps in order, then removed.
    shift
    (( $# > 0 )) || { echo 'fresh-group needs at least one step' >&2; exit 2; }
    for step in "$@"; do
      case "$step" in
        registry-bootstrap|registry-operator|registry-stock-check|registry-enroll|browser|contracts|incoming-late-cutover|registry-placement|registry-mode-change|registry-rotation|registry-placement-two-node|incoming-mode-change|incoming-public-mechanisms|incoming-public-journey|incoming-public-shapes|incoming-public-failures|incoming-two-node|account-lifecycle-two-node|incoming-goat-journey|incoming-moover-journey|database-contracts|migration|interop-profile|interop-acceptance|plc-recovery|process-crash|managed-recovery|authority-drills|resilience) ;;
        *) echo "Unknown fresh-group step: $step" >&2; exit 2 ;;
      esac
    done
    # The two-node profile is chosen at install time and start-up, so its
    # settings are exported here, before prepare and up, for every child step.
    # It runs alone: the other steps assume one Entryway container.
    for step in "$@"; do
      if [[ "$step" == incoming-late-cutover ]]; then
        (( $# == 1 )) || { echo 'incoming-late-cutover runs in its own fresh group' >&2; exit 2; }
        export ENTRYWAY_LATE_CUTOVER=1
      fi
      if [[ "$step" == incoming-mode-change ]]; then
        (( $# == 1 )) || { echo 'incoming-mode-change runs in its own fresh group' >&2; exit 2; }
        export ENTRYWAY_LATE_CUTOVER=1
      fi
      if [[ "$step" == incoming-two-node || "$step" == account-lifecycle-two-node || "$step" == registry-placement-two-node ]]; then
        (( $# == 1 )) || { echo 'two-node journey runs alone in its own group' >&2; exit 2; }
        export DATABASE_BACKEND=postgresql DEPLOYMENT_MODE=multi-node ENTRYWAY_PROFILE_NODE_COUNT=2
        export DATABASE_URL=postgresql://authority_owner@entryway-postgres/account_authority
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
    temp=$(mktemp -d "$root/tests/.runtime/hypercerts-entryway-e2e.XXXXXX")
    export SANDBOX_CHECKOUT="$temp/atmosphereinabox"
    cleanup() {
      result=$?
      if (( result != 0 )) && [[ "${KEEP_FAILED_SANDBOX:-0}" == 1 ]]; then
        echo "Preserved project $SANDBOX_PROJECT at $temp" >&2
      else
        if [[ -f "$SANDBOX_CHECKOUT/compose.yaml" ]] \
          && ! { docker --context "$DOCKER_CONTEXT" compose --project-name "$SANDBOX_PROJECT" -f "$SANDBOX_CHECKOUT/compose.yaml" -f "$root/tests/atmosphere/stacks/incoming-source-mail.yaml" --profile '*' down --volumes --remove-orphans \
            && assert_project_empty "$SANDBOX_PROJECT"; }; then
          echo "Scoped cleanup failed; preserved $temp for project $SANDBOX_PROJECT" >&2
          (( result != 0 )) || result=1
          echo "Group exit: $result; reports: $ACCEPTANCE_REPORT_DIR"
          exit "$result"
        fi
        rm -rf -- "$temp"
      fi
      echo "Group exit: $result; reports: $ACCEPTANCE_REPORT_DIR"
      exit "$result"
    }
    trap cleanup EXIT
    exit_on_signals
    "$root/tests/local.sh" prepare
    "$root/tests/local.sh" up
    for step in "$@"; do
      echo "== $step"
      if [[ "$step" == incoming-late-cutover ]]; then
        "$root/tests/local.sh" _incoming-late-cutover-run
      elif [[ "$step" == incoming-mode-change ]]; then
        "$root/tests/local.sh" _incoming-mode-change-run
      else
        "$root/tests/local.sh" "$step"
      fi
    done
    ;;
  prepare)
    if test -f state/manifest.json; then guard_project; fi
    "$root/tests/atmosphere/prepare.sh"
    cd "$sandbox"
    deno task install
    if test -f state/manifest.json; then
      deno task sandbox status
      deno task sandbox check
    else
      deno task sandbox create --manifest "$root/tests/sandbox.json" --project "$project" --subnet auto
      deno task sandbox check
    fi
    ;;
  up)
    require_state
    if [[ "${DATABASE_BACKEND:-sqlite}" == postgresql ]]; then
      compose up -d --wait entryway-postgres
    fi
    deno task sandbox up --build
    compose up -d --wait --no-deps pds3
    compose build "${test_images[@]}"
    deno task sandbox access --json > "$sandbox/access.json"
    node "$root/tests/atmosphere/validate-access.mjs" "$sandbox/access.json" "$project"
    # Every sandbox enrolls and enables all its hosts in a bootstrapped
    # registry before any journey runs.
    "$root/tests/local.sh" registry-enroll
    ;;
  registry-enroll)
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
      compose restart "${registry_nodes[@]}"
      compose up -d --wait "${registry_nodes[@]}"
    fi
    rm -f "$registry_prepare"
    registry_associate=$(mktemp "$sandbox/.registry-enroll.XXXXXX")
    compose run --rm --no-deps test node tests/support/enroll-registry.mjs associate > "$registry_associate"
    cat "$registry_associate"
    if grep -q 'activated=true' "$registry_associate"; then
      # A node started in the bootstrap phase serves administration only until
      # restarted into the serving phase.
      compose restart "${registry_nodes[@]}"
      compose up -d --wait "${registry_nodes[@]}"
    fi
    rm -f "$registry_associate"
    compose run --rm --no-deps test node tests/support/enroll-registry.mjs enable
    ;;
  incoming-late-cutover)
    exec "$root/tests/local.sh" fresh-group incoming-late-cutover
    ;;
  _incoming-late-cutover-run)
    require_state
    prepare_incoming_access
    # Enrollment is stock; a real mode change (successor, restart, check,
    # promote with the operator's declaration) makes pds1 stage-capable.
    compose run --rm --no-deps test node tests/support/registry-admin.mjs stage pds1 mode staged
    compose restart pds1
    compose up -d --wait pds1
    compose run --rm --no-deps test node tests/support/registry-admin.mjs promote pds1 --mode-declared
    compose run --rm --no-deps --volume "$sandbox/incoming-access.json:/run/incoming-access.json:ro" \
      -e INCOMING_ACCESS_PATH=/run/incoming-access.json -e "INCOMING_PROJECT=$project" -e INCOMING_LATE_CUTOVER=1 \
      browser npx --no-install playwright test --config tests/playwright.config.mjs 2>&1 | tee "$artifacts/incoming-late-cutover.log" | python3 "$root/scripts/ci-summary.py"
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
  contracts)
    require_state
    compose run --rm --no-deps test node tests/support/smtp-tls-relay.mjs
    compose run --rm --no-deps test node tests/support/smtp-data-faults.mjs
    compose run --rm --no-deps test node tests/support/run-contracts.mjs 2>&1 | tee "$artifacts/contracts.log" | python3 "$root/scripts/ci-summary.py"
    ;;
  database-contracts|database-dialects)
    require_state
    compose up -d --wait entryway-postgres
    # The suites share no state: SQLite uses in-memory databases in its own
    # container, PostgreSQL gives each test a private schema, and each writes
    # distinct report files. Output goes to per-backend logs so the two runs
    # cannot interleave; summaries print after both finish.
    printf "Database domain=%s backends=sqlite,postgresql\n" "${DATABASE_DOMAIN:-all}"
    pids=()
    concurrency_env=()
    if [[ -n "${DATABASE_CONTRACT_CONCURRENCY:-}" ]]; then
      concurrency_env=(-e "DATABASE_CONTRACT_CONCURRENCY=$DATABASE_CONTRACT_CONCURRENCY")
    fi
    backends=(sqlite postgresql)
    for backend in "${backends[@]}"; do
      (
        result=0
        compose run --rm --no-deps "${concurrency_env[@]}" -e "DATABASE_DOMAIN=${DATABASE_DOMAIN:-}" -e "CONTRACT_DATABASE_BACKEND=$backend" -e CONTRACT_DATABASE_URL=postgresql://authority_owner@entryway-postgres/account_authority test node tests/support/run-database-contracts.mjs > "$artifacts/database-${DATABASE_DOMAIN:-all}-$backend.log" 2>&1 || result=$?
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
  migration)
    require_state
    exec 9> "$artifacts/migration.lock"
    flock -n 9 || { echo 'Another migration flow is running' >&2; exit 2; }
    migration_command prepare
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
    migration_command verify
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
    # Profile remains exit 2; record and assert exactly the predeclared product gap.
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
    deno task sandbox down
    # Profiled services (database, moover) survive a plain down. No --volumes: down retains state.
    compose --profile '*' down
    assert_project_empty "$project"
    ;;
  status)
    require_state
    deno task sandbox status
    ;;
  *)
    echo 'Usage: ./tests/local.sh fresh|fresh-group <steps...>|prepare|up|registry-enroll|browser|incoming-late-cutover|registry-placement|registry-mode-change|registry-rotation|registry-placement-two-node|incoming-mode-change|incoming-public-mechanisms|incoming-public-journey|incoming-public-shapes|incoming-public-failures|incoming-two-node|account-lifecycle-two-node|incoming-goat-journey|incoming-moover-journey|contracts|database-contracts|database-profile|resilience-profiles|migration|migration-resume|reverify|interop-profile|interop-acceptance|plc-recovery|process-crash|managed-recovery|authority-drills|resilience|all|status|down'
    echo 'all requires a fresh project fixture; down retains state and volumes. No implicit reset.'
    ;;
esac

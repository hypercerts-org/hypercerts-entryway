#!/usr/bin/env bash
# Operators: run only in the isolated, disposable SQLite transfer-history project.
# Internal step: only the launcher's private allocation and token may enter.
[[ -n "${MANAGED_RETURN_OWNER_MANIFEST:-}" && -n "${MANAGED_RETURN_ALLOCATION_TOKEN:-}" && -n "${SANDBOX_CHECKOUT:-}" && -n "${SANDBOX_PROJECT:-}" ]] || { echo 'Missing managed-return allocation ownership' >&2; exit 2; }
source "$(dirname -- "${BASH_SOURCE[0]}")/operational-common.sh"
[[ "$DOCKER_CONTEXT" == rootless ]] || { echo 'Managed return requires rootless Docker' >&2; exit 2; }
[[ "$project" == hypercerts-entryway-group-* && "${ENTRYWAY_TRANSFER_HISTORY:-0}" == 1 ]] || { echo 'Managed return requires a disposable transfer-history project' >&2; exit 2; }
[[ "${DATABASE_BACKEND:-sqlite}" == sqlite && "${DEPLOYMENT_MODE:-single-node}" == single-node && -z "${DATABASE_URL:-}" ]] || { echo 'Managed return requires single-node SQLite' >&2; exit 2; }
[[ -n "${MANAGED_RETURN_OWNER_MANIFEST:-}" ]] || { echo 'Missing managed-return project ownership' >&2; exit 2; }
node "$root/tests/support/managed-return-owner-guard.mjs" "$MANAGED_RETURN_OWNER_MANIFEST" "$project" "$sandbox"
run="$(date +%s)-$$"
name="managed-return-$run"
directory="$artifacts/$name"
mkdir -m 700 "$directory"
export MANAGED_RETURN_FAULT_CONFIG="/app/artifacts/$name/fault-config.json"
# Validate the owned allocation and the rendered base and overlay models
# immediately before each mutation; a mismatch preserves all state.
guard_owned() {
  node "$root/tests/support/managed-return-owner-guard.mjs" "$MANAGED_RETURN_OWNER_MANIFEST" "$project" "$sandbox" || return 1
  node "$root/tests/support/managed-return-compose-guard.mjs" "$DOCKER_CONTEXT" "$project" "$sandbox" "$root" base || return 1
  node "$root/tests/support/managed-return-compose-guard.mjs" "$DOCKER_CONTEXT" "$project" "$sandbox" "$root" overlay || return 1
}
compose() { timeout --foreground "${OPERATIONAL_COMMAND_TIMEOUT_SECONDS:-240}" docker --context "$DOCKER_CONTEXT" compose --project-name "$project" -f "$sandbox/compose.yaml" -f "$root/tests/atmosphere/stacks/managed-return-restart.yaml" "$@"; }
browser_name="${project}-managed-return-browser"
browser_pid=''
health() {
  for _ in {1..60}; do
    if compose exec -T pds1 node -e 'fetch("https://entryway.atmosbox.test/_health",{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' >/dev/null 2>&1; then return; fi
    sleep 1
  done
  return 1
}
# Terminate the live browser then print
# the bounded log with numeric codes redacted. The log holds no credentials.
browser_failure_detail() {
  if [[ -n "$browser_pid" ]] && kill -0 "$browser_pid" 2>/dev/null; then
    kill -TERM "$browser_pid" 2>/dev/null || true
    for _ in {1..20}; do kill -0 "$browser_pid" 2>/dev/null || break; sleep 1; done
  fi
  echo '--- managed-return browser log (tail) ---' >&2
  tail -n 80 "$directory/browser.log" 2>/dev/null | sed -E 's/[0-9]{6,}/[digits]/g' | cut -c1-400 >&2 || true
}
wait_file() {
  local path=$1
  for _ in {1..170}; do
    [[ -f "$path" && ! -L "$path" ]] && return
    if [[ -n "$browser_pid" ]] && ! kill -0 "$browser_pid" 2>/dev/null; then
      echo "Managed return browser exited before checkpoint: $(basename "$path")" >&2
      browser_failure_detail
      return 1
    fi
    sleep 1
  done
  echo "Managed return checkpoint timed out: $(basename "$path")" >&2
  browser_failure_detail
  return 1
}
finish() {
  local code=$?
  trap - EXIT INT TERM
  remove_owned "$browser_name" || code=1
  if [[ -n "$browser_pid" ]]; then wait "$browser_pid" || code=1; fi
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Recreate this owned service before the browser starts so the same container
# can be killed and restarted with the lazily armed test-only preload.
guard_owned || exit 1
compose up -d --no-deps --force-recreate entryway >/dev/null
health
record_candidate managed-return-restart
primary=$(compose ps -q entryway)
[[ -n "$primary" && "$primary" != *$'\n'* ]] || exit 1
[[ "$(docker --context "$DOCKER_CONTEXT" inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' "$primary")" == "$project" ]] || exit 1
[[ "$(docker --context "$DOCKER_CONTEXT" inspect --format '{{ index .Config.Labels "com.docker.compose.service" }}' "$primary")" == entryway ]] || exit 1
image=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.Image}}' "$primary")
volume=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$primary")
[[ -n "$volume" && "$(docker --context "$DOCKER_CONTEXT" volume inspect --format '{{ index .Labels "com.docker.compose.project" }}' "$volume")" == "$project" ]] || exit 1
for file in tests/support/managed-return-fault.mjs tests/support/managed-return-fault-preload.mjs tests/support/managed-return-controller-cli.mjs tests/support/managed-return-controller-evidence.mjs tests/support/managed-return-projection.mjs; do
  [[ "$(sha256sum "$root/$file" | cut -d' ' -f1)" == "$(docker --context "$DOCKER_CONTEXT" exec "$primary" sha256sum "/app/$file" | cut -d' ' -f1)" ]] || { echo "Entryway image source mismatch: $file" >&2; exit 1; }
done
for file in tests/browser/transfer-history.spec.mjs tests/support/managed-return-projection.mjs tests/support/managed-return-browser-cut.mjs tests/support/managed-return-secret-input.mjs; do
  [[ "$(sha256sum "$root/$file" | cut -d' ' -f1)" == "$(docker --context "$DOCKER_CONTEXT" run --rm --entrypoint sha256sum "$project-browser:local" "/app/$file" | cut -d' ' -f1)" ]] || { echo "Browser image source mismatch: $file" >&2; exit 1; }
done
pds_image=$(docker --context "$DOCKER_CONTEXT" inspect "${project}-pds1-1" --format '{{.Image}}')
for host in pds2 pds-history-c; do
  [[ "$(docker --context "$DOCKER_CONTEXT" inspect "${project}-${host}-1" --format '{{.Image}}')" == "$pds_image" ]] || { echo 'Managed PDS image mismatch' >&2; exit 1; }
done
compose run --rm --no-deps --name "$browser_name" -e TRANSFER_HISTORY=1 -e TRANSFER_HISTORY_PHASE=before -e "TRANSFER_HISTORY_RUN=$run" -e MANAGED_RETURN_RESTART=1 -e "MANAGED_RETURN_HANDOFF=/app/artifacts/$name" browser npx --no-install playwright test --config tests/playwright.config.mjs --grep 'managed return interrupted after PLC apply' > "$directory/browser.log" 2>&1 &
browser_pid=$!
wait_file "$directory/ready.json"
compose exec -T entryway node tests/support/managed-return-controller-cli.mjs arm "/app/artifacts/$name" "$run"
wait_file "$directory/plc-return-fault.json"
# The CLI independently reads the real canonical PLC head and the SQLite
# projection while the successful delegate is still held inside this worker.
compose exec -T entryway node tests/support/managed-return-controller-cli.mjs cut "/app/artifacts/$name" "$run"
started=$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "$primary")
guard_owned || exit 1
docker --context "$DOCKER_CONTEXT" kill --signal KILL "$primary" >/dev/null
[[ "$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.Running}} {{.State.ExitCode}}' "$primary")" == 'false 137' ]] || { echo 'Worker was not isolated by SIGKILL' >&2; exit 1; }
# The overlay sets the lease to 15 seconds. Wait beyond the full bound after
# SIGKILL, including any heartbeat immediately before termination.
sleep 16
# The accepted response was fully drained before the persisted cut marker;
# successful canonical read proves the nominated upstream has settled.
guard_owned || exit 1
docker --context "$DOCKER_CONTEXT" start "$primary" >/dev/null
[[ "$(compose ps -q entryway)" == "$primary" ]] || exit 1
[[ "$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.Image}}' "$primary")" == "$image" ]] || exit 1
[[ "$(docker --context "$DOCKER_CONTEXT" inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$primary")" == "$volume" ]] || exit 1
[[ "$(docker --context "$DOCKER_CONTEXT" inspect --format '{{.State.StartedAt}}' "$primary")" != "$started" ]] || exit 1
health
compose exec -T entryway node tests/support/managed-return-controller-cli.mjs restart "/app/artifacts/$name" "$run"
wait_file "$directory/completed.json"
compose exec -T entryway node tests/support/managed-return-controller-cli.mjs final "/app/artifacts/$name" "$run"
wait "$browser_pid"
browser_pid=''
echo 'Managed return restart assertions completed; retain evidence for review.'

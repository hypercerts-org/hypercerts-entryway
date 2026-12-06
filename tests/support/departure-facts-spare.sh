#!/usr/bin/env bash
# Operators: run only through ./tests/local.sh departure-facts-spare <run
# directory>, with DEPARTURE_FACTS_SPARE_HEAD (the 40-hex head the supervisor
# named) and DEPARTURE_FACTS_SPARE_ROOT_CAUSE (the slug of the root-cause
# record) in the environment. DEPARTURE_FACTS_SPARE_MODE selects the one spare:
# restore (the default) re-restores the held bundle; capture completes a
# capture that did not finish (decisions 2026-12-06-b0-spare-head-rule and
# 2026-12-06-b0-capture-spare). One time either way. It never builds, runs
# `prepare` or `sandbox create`, and never runs `down` before its teardown.
#
# Order: admission (read-only) -> spare.json -> stop (restore mode) or set-aside,
# helper sweep, capture, anchor re-check, seal (capture mode) -> restore -> up -> gate ->
# legs together -> receipts -> teardown.
[[ -n "${DEPARTURE_FACTS_OWNER_MANIFEST:-}" && -n "${DEPARTURE_FACTS_ALLOCATION_TOKEN:-}" && -n "${SANDBOX_CHECKOUT:-}" && -n "${SANDBOX_PROJECT:-}" && -n "${ACCEPTANCE_REPORT_DIR:-}" && -n "${DOCKER_CONTEXT:-}" ]] || { echo 'Missing departure-facts allocation ownership' >&2; exit 2; }
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
owner=$(dirname "$DEPARTURE_FACTS_OWNER_MANIFEST")
bundle="$owner/bundle"
spare_report="$ACCEPTANCE_REPORT_DIR/spare"
legs=(A B X)
if [[ "${DEPARTURE_FACTS_SLOT_STUB:-}" == 1 ]]; then
  build_slot="$root/tests/support/departure-facts-stubs/build.mjs"
  leg_slot="$root/tests/support/departure-facts-stubs/leg.mjs"
else
  build_slot="$root/tests/support/departure-facts-build.mjs"
  leg_slot="$root/tests/support/departure-facts-leg.mjs"
fi
guard_args=("$root" "$DEPARTURE_FACTS_OWNER_MANIFEST" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "$DOCKER_CONTEXT" state)
guard() { node "$root/tests/support/departure-facts-owner-guard.mjs" "${guard_args[@]}" "$@" || exit 75; }
snapshot() { node "$root/tests/support/departure-facts-snapshot.mjs" "$@"; }
phase() { guard; printf 'departure-facts spare phase=%s status=started\n' "$1"; }
finished() { printf 'departure-facts spare phase=%s status=finished\n' "$1"; }

# The capture archives host state with tar. The launcher resolves it once, as
# tests/local.sh does for git, and the snapshot script takes only that path. A
# missing tar is found before anything is spent.
ENTRYWAY_TAR_BIN=$(command -v tar || true)
export ENTRYWAY_TAR_BIN
[[ -n "$ENTRYWAY_TAR_BIN" ]] || { echo 'code=DEPARTURE_FACTS_TOOLS' >&2; exit 2; }

# Admission: read-only; a refusal here leaves no spare.json and consumes nothing.
guard admission
node "$root/tests/support/departure-facts-spare.mjs" admit || exit 1
snapshot admit-spare || exit 1
if [[ "${DEPARTURE_FACTS_SPARE_MODE-restore}" == capture ]]; then
  node "$root/tests/support/departure-facts-spare.mjs" admit-capture-late || exit 1
  capture_mode=1
else
  capture_mode=0
fi
node "$root/tests/support/departure-facts-spare.mjs" record || exit 1

pids=()
stop_legs() {
  local pid
  for pid in "${pids[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
}
# The end of the spare (B7): success tears down; a failure tears down too unless
# the hold switch keeps the run for the root-cause pass; release closes it.
conclude() {
  local result=$1
  if (( result != 0 )) && [[ "${DEPARTURE_FACTS_HOLD_BUNDLE:-0}" == 1 ]]; then
    echo "Held bundle for root-cause pass: $owner (close it with ./tests/local.sh departure-facts-release $owner)" >&2
    exit "$result"
  fi
  printf 'departure-facts spare phase=teardown status=started\n'
  "$root/tests/local.sh" departure-facts-release "$owner" || result=1
  exit "$result"
}
trap 'stop_legs; conclude 130' INT
trap 'stop_legs; conclude 143' TERM
fail_phase() { printf 'departure-facts spare phase=%s status=failed\n' "$1"; conclude 1; }

# From here the spare is consumed, so every step that can fail ends through
# fail_phase and therefore through conclude (teardown, or held per the switch).
mkdir -p "$spare_report/receipts" || fail_phase stop
if (( capture_mode == 1 )); then
  # Capture mode (decision 2026-12-06-b0-capture-spare §3.5): no stop, start or
  # up before the seal; the capture runs in its own process group so a signal
  # can end it, and a capture that did not finish leaves no seal.
  phase capture
  cp -- "$ACCEPTANCE_REPORT_DIR/receipts/rows-build.json" "$spare_report/receipts/rows-build.json" || fail_phase capture
  setsid node "$root/tests/support/departure-facts-snapshot.mjs" capture-spare &
  pids+=("$!")
  capture_status=0
  wait "${pids[0]}" || capture_status=$?
  pids=()
  (( capture_status == 0 )) || fail_phase capture
  finished capture
  guard
else
  phase stop
  # Evidence separation (decision §3.8): the spare writes only under
  # <report>/spare/; the main attempt's files keep their names and bytes.
  cp -- "$ACCEPTANCE_REPORT_DIR/receipts/rows-build.json" "$spare_report/receipts/rows-build.json" || fail_phase stop
  snapshot stop || fail_phase stop
  finished stop
fi

phase restore
snapshot restore || fail_phase restore
guard
up_output="$owner/spare-restore-up.log"
up_status=0
"$root/tests/local.sh" up 2>&1 | tee "$up_output" || up_status=$?
if grep -q '^registry-targets=updated$' "$up_output" || grep -q 'REGISTRY_TARGETS_CHANGED' "$up_output"; then
  echo 'code=DEPARTURE_FACTS_REGISTRY_TARGETS: the registry targets changed after the restore' >&2
  fail_phase restore
fi
(( up_status == 0 )) || fail_phase restore
if ! grep -q '^registry-targets=unchanged$' "$up_output" \
  || ! grep -q 'activated=false' "$up_output" \
  || ! grep -Eq 'hosts=([0-9]+) enabled=\1$' "$up_output"; then
  echo 'code=DEPARTURE_FACTS_REGISTRY_TARGETS: the restore did not report unchanged targets and every host enabled' >&2
  fail_phase restore
fi
finished restore

phase gate
# The observe slot writes <bundle>/observed.json. The main attempt's copy is set
# aside for the call and put back, and the spare's copy goes to <report>/spare/.
observed_stash="$owner/main-observed.stash"
[[ ! -e "$bundle/observed.json" ]] || mv -- "$bundle/observed.json" "$observed_stash" || fail_phase gate
observe_status=0
node "$build_slot" observe "$bundle" || observe_status=$?
[[ ! -e "$bundle/observed.json" ]] || mv -- "$bundle/observed.json" "$spare_report/observed.json" || fail_phase gate
[[ ! -e "$observed_stash" ]] || mv -- "$observed_stash" "$bundle/observed.json" || fail_phase gate
(( observe_status == 0 )) || fail_phase gate
snapshot gate || fail_phase gate
finished gate

departure_failed=0
if grep -q '"departure": "failed"' "$bundle/build-summary.json" 2>/dev/null; then
  departure_failed=1
  legs=(X)
  echo 'departure-facts departure=failed: only leg X runs'
fi
phase legs
for leg in "${legs[@]}"; do
  setsid node "$leg_slot" "$leg" "$bundle" "$spare_report/receipts" > "$spare_report/leg-$leg.log" 2>&1 &
  pids+=("$!")
  printf 'departure-facts leg=%s started\n' "$leg"
done
result=0
for index in "${!pids[@]}"; do
  status=0
  wait "${pids[$index]}" || status=$?
  printf 'departure-facts leg=%s exit=%s\n' "${legs[$index]}" "$status"
  (( status == 0 )) || result=1
done
pids=()
(( departure_failed == 0 )) || result=1
(( result == 0 )) && finished legs || printf 'departure-facts spare phase=legs status=failed\n'

phase receipts
snapshot identity "$spare_report/departure-facts-restore-gate.txt" || fail_phase receipts
if [[ "${DEPARTURE_FACTS_SLOT_STUB:-}" != 1 ]]; then
  node "$root/tests/support/departure-facts-merge.mjs" "$spare_report/receipts" "$owner/seal.json" || fail_phase receipts
fi
finished receipts
conclude "$result"

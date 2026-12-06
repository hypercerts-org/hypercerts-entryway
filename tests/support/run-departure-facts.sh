#!/usr/bin/env bash
# Operators: run only through ./tests/local.sh departure-facts. This is the
# internal step of that group; only the launcher's private allocation and
# token may enter (plan 013a §4).
#
# Phases, in order: build, capture, restore, gate, legs, receipts. Teardown is
# the launcher's cleanup. The owner guard runs before every phase.
[[ -n "${DEPARTURE_FACTS_OWNER_MANIFEST:-}" && -n "${DEPARTURE_FACTS_ALLOCATION_TOKEN:-}" && -n "${SANDBOX_CHECKOUT:-}" && -n "${SANDBOX_PROJECT:-}" && -n "${ACCEPTANCE_REPORT_DIR:-}" && -n "${DOCKER_CONTEXT:-}" ]] || { echo 'Missing departure-facts allocation ownership' >&2; exit 2; }
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
owner=$(dirname "$DEPARTURE_FACTS_OWNER_MANIFEST")
bundle="$owner/bundle"
legs=(A B X)
# The build, observe and leg slots. The lifecycle tests switch to their stubs
# with DEPARTURE_FACTS_SLOT_STUB=1; a live run never does.
if [[ "${DEPARTURE_FACTS_SLOT_STUB:-}" == 1 ]]; then
  build_slot="$root/tests/support/departure-facts-stubs/build.mjs"
  leg_slot="$root/tests/support/departure-facts-stubs/leg.mjs"
else
  build_slot="$root/tests/support/departure-facts-build.mjs"
  leg_slot="$root/tests/support/departure-facts-leg.mjs"
fi
snapshot() { node "$root/tests/support/departure-facts-snapshot.mjs" "$@"; }
guard() {
  node "$root/tests/support/departure-facts-owner-guard.mjs" "$root" "$DEPARTURE_FACTS_OWNER_MANIFEST" "$SANDBOX_PROJECT" "$SANDBOX_CHECKOUT" "$DOCKER_CONTEXT" state || exit 75
}
phase() { guard; printf 'departure-facts phase=%s status=started\n' "$1"; }
finished() { printf 'departure-facts phase=%s status=finished\n' "$1"; }
refuse() { printf 'departure-facts phase=%s status=failed\n' "$1"; exit "${2:-1}"; }

# The capture archives host state with tar. The launcher resolves it once, as
# tests/local.sh does for git, and the snapshot script takes only that path. A
# missing tar is found before anything is spent.
ENTRYWAY_TAR_BIN=$(command -v tar || true)
export ENTRYWAY_TAR_BIN
[[ -n "$ENTRYWAY_TAR_BIN" ]] || { echo 'code=DEPARTURE_FACTS_TOOLS' >&2; exit 2; }

pids=()
stop_legs() {
  local pid
  for pid in "${pids[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
}
trap 'stop_legs; exit 130' INT
trap 'stop_legs; exit 143' TERM

phase build
node "$build_slot" build "$bundle" || refuse build
finished build
# A failed departure is a finding: the bundle is still captured and restored,
# only leg X runs (its control cells), and the run exits non-zero.
departure_failed=0
if grep -q '"departure": "failed"' "$bundle/build-summary.json" 2>/dev/null; then
  departure_failed=1
  legs=(X)
  echo 'departure-facts departure=failed: only leg X runs'
fi

phase capture
snapshot stop || refuse capture
guard
snapshot capture || refuse capture
finished capture

phase restore
snapshot restore || refuse restore
guard
# `up` is unchanged. Its output is kept in the private run directory only to
# check the registry lines; the launcher's teardown removes it.
up_output="$owner/restore-up.log"
up_status=0
"$root/tests/local.sh" up 2>&1 | tee "$up_output" || up_status=$?
if grep -q '^registry-targets=updated$' "$up_output" || grep -q 'REGISTRY_TARGETS_CHANGED' "$up_output"; then
  echo 'code=DEPARTURE_FACTS_REGISTRY_TARGETS: the registry targets changed after the restore' >&2
  refuse restore
fi
(( up_status == 0 )) || refuse restore
if ! grep -q '^registry-targets=unchanged$' "$up_output" \
  || ! grep -q 'activated=false' "$up_output" \
  || ! grep -Eq 'hosts=([0-9]+) enabled=\1$' "$up_output"; then
  echo 'code=DEPARTURE_FACTS_REGISTRY_TARGETS: the restore did not report unchanged targets and every host enabled' >&2
  refuse restore
fi
finished restore

phase gate
node "$build_slot" observe "$bundle" || refuse gate
snapshot gate || refuse gate
finished gate

phase legs
mkdir -p "$ACCEPTANCE_REPORT_DIR/receipts"
for leg in "${legs[@]}"; do
  # setsid: each leg is its own process group, so a signal reaches whatever it runs.
  setsid node "$leg_slot" "$leg" "$bundle" "$ACCEPTANCE_REPORT_DIR/receipts" > "$ACCEPTANCE_REPORT_DIR/leg-$leg.log" 2>&1 &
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
(( result == 0 )) && finished legs || printf 'departure-facts phase=legs status=failed\n'

phase receipts
snapshot identity "$ACCEPTANCE_REPORT_DIR/departure-facts-restore-gate.txt" || refuse receipts
# The merge covers the matrix exactly once or writes nothing. The stubs write no rows.
if [[ "${DEPARTURE_FACTS_SLOT_STUB:-}" != 1 ]]; then
  node "$root/tests/support/departure-facts-merge.mjs" "$ACCEPTANCE_REPORT_DIR/receipts" || refuse receipts
fi
finished receipts
exit "$result"

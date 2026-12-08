#!/usr/bin/env bash
# Run all three deployment resilience profiles concurrently locally (each owns
# an isolated disposable AiaB sandbox), then assert all receipts together.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
export ACCEPTANCE_REPORT_DIR="${ACCEPTANCE_REPORT_DIR:-$root/tests/artifacts}/resilience-profiles-$(date +%s)-$$"
export PROFILE_COLLECTION_INDEX="$ACCEPTANCE_REPORT_DIR/profiles.tsv"
export KEEP_PROFILE_SANDBOX=1
mkdir -p "$ACCEPTANCE_REPORT_DIR"
source "$root/tests/support/rootless-docker.sh"

profiles=(sqlite-single-node postgresql-single-node postgresql-multi-node)
pids=()
stop_profiles() {
  local pid
  for pid in "${pids[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  wait
}
trap 'stop_profiles; exit 130' INT
trap 'stop_profiles; exit 143' TERM

for profile in "${profiles[@]}"; do
  index_part="$ACCEPTANCE_REPORT_DIR/index-$profile.tsv"
  PROFILE_COLLECTION_INDEX="$index_part" \
    setsid bash "$root/tests/support/run-resilience-profile.sh" "$profile" \
    > "$ACCEPTANCE_REPORT_DIR/$profile.console.log" 2>&1 &
  pids+=("$!")
  echo "Started resilience profile $profile (log: $ACCEPTANCE_REPORT_DIR/$profile.console.log)"
done

failed=0
for i in "${!profiles[@]}"; do
  profile=${profiles[$i]}
  status=0
  wait "${pids[$i]}" || status=$?
  echo "Resilience profile $profile: exit $status"
  (( status == 0 )) || failed=$status
done
(( failed == 0 )) || exit "$failed"

cat "$ACCEPTANCE_REPORT_DIR"/index-*.tsv > "$PROFILE_COLLECTION_INDEX"
result=0
node "$root/tests/support/assert-resilience-profiles.mjs" "$ACCEPTANCE_REPORT_DIR" "$ACCEPTANCE_REPORT_DIR" \
  2>&1 | tee "$ACCEPTANCE_REPORT_DIR/assert-all.log" | python3 "$root/scripts/ci-summary.py" || result=$?
echo "Deployment profile assertion: exit $result"
(( result == 0 )) || exit "$result"

while IFS=$'\t' read -r profile directory; do
  mapfile -t identity < "$ACCEPTANCE_REPORT_DIR/$directory/sandbox-identity.txt"
  SANDBOX_PROJECT="${identity[1]}" docker --context "$DOCKER_CONTEXT" compose --project-name "${identity[1]}" -f "${identity[0]}/compose.yaml" down --volumes --remove-orphans
done < "$PROFILE_COLLECTION_INDEX"

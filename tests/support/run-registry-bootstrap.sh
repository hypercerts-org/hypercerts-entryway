#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
: "${SANDBOX_CHECKOUT:?}" "${SANDBOX_PROJECT:?}"
source "$root/tests/support/rootless-docker.sh"
mode=${1:-bootstrap}
[[ "$mode" == bootstrap || "$mode" == stock-check || "$mode" == operator || "$mode" == skew ]] || exit 2
export REGISTRY_BOOTSTRAP_DATABASE="registry_bootstrap_$(date +%s)_$$"
base=(-f "$SANDBOX_CHECKOUT/compose.yaml" -f "$root/tests/atmosphere/stacks/incoming-source-mail.yaml")
registry=(-f "$root/tests/atmosphere/stacks/registry-bootstrap.yaml")
compose() { docker --context "$DOCKER_CONTEXT" compose --project-name "$SANDBOX_PROJECT" "${base[@]}" "${registry[@]}" "$@"; }
stale_compose() { docker --context "$DOCKER_CONTEXT" compose --project-name "$SANDBOX_PROJECT" "${base[@]}" "${registry[@]}" -f "$root/tests/atmosphere/stacks/registry-stale.yaml" "$@"; }
ingress_image="$SANDBOX_PROJECT-shipped-ingress:local"
ingress_compose() { docker --context "$DOCKER_CONTEXT" compose --project-name "$SANDBOX_PROJECT" "${base[@]}" "${registry[@]}" -f "$root/tests/atmosphere/stacks/registry-shipped-ingress.yaml" "$@"; }
main_keyring_digest=
# SHA-256 of the main authority's keyring, computed in the configure container
# and never printed; the bootstrap fixture must not replace that file.
main_keyring_hash() {
  compose run --rm --no-deps --entrypoint sha256sum configure /config/registry-keyring.json | cut -d' ' -f1
}
restore() {
  result=$?
  if [[ -n "$main_keyring_digest" ]]; then
    if [[ "$(main_keyring_hash)" == "$main_keyring_digest" ]]; then
      echo 'main-keyring=unchanged'
    else
      echo 'main-keyring=changed'
      result=1
    fi
  fi
  # An interrupted skew run may leave its one-off container or log directory.
  [[ -z "${early_name:-}" ]] || docker --context "$DOCKER_CONTEXT" rm --force "$early_name" >/dev/null 2>&1 || :
  [[ -z "${early_log:-}" ]] || rm -rf "$early_log"
  compose stop bootstrap-a bootstrap-b bootstrap-router || result=1
  ingress_compose rm --force --stop shipped-ingress || result=1
  docker --context "$DOCKER_CONTEXT" image rm --force "$ingress_image" >/dev/null 2>&1 || :
  docker --context "$DOCKER_CONTEXT" compose --project-name "$SANDBOX_PROJECT" "${base[@]}" up -d --no-deps --wait entryway-ingress pds1 || result=1
  exit "$result"
}
trap restore EXIT
node "$root/tests/atmosphere/validate-access.mjs" "$SANDBOX_CHECKOUT/access.json" "$SANDBOX_PROJECT"
registry_origin=$(node --input-type=module -e 'import {readFileSync} from "node:fs"; console.log(JSON.parse(readFileSync(process.argv[1], "utf8")).entrywayUrl)' "$SANDBOX_CHECKOUT/incoming-access.json")
export REGISTRY_TEST_DNS=$(node --input-type=module -e 'import {readFileSync} from "node:fs"; const access=JSON.parse(readFileSync(process.argv[1],"utf8")); console.log(access.network.dnsAddress)' "$SANDBOX_CHECKOUT/access.json")
gateway=$(node --input-type=module -e 'import {readFileSync} from "node:fs"; const access=JSON.parse(readFileSync(process.argv[1],"utf8")); console.log(access.network.httpsGatewayAddress)' "$SANDBOX_CHECKOUT/access.json")
compose up -d --wait entryway-postgres
if [[ "${ENTRYWAY_NO_BUILD:-0}" != 1 && "${ENTRYWAY_PREBUILT_RUNTIME:-0}" != 1 ]]; then
  compose build test
fi
# Verify the fixture boundary and callers inside the candidate image before use.
fixture_files=(tests/atmosphere/registry-http.mjs tests/atmosphere/registry-bootstrap.mjs tests/atmosphere/registry-operator.mjs tests/atmosphere/registry-stock-check.mjs tests/atmosphere/registry-serving.mjs tests/atmosphere/registry-serving-browser.mjs tests/atmosphere/registry-stale.mjs tests/atmosphere/registry-shipped-ingress.mjs tests/atmosphere/registry-skew.mjs tests/support/prepare-registry-skew.mjs)
expected=$(cd "$root" && sha256sum "${fixture_files[@]}")
actual=$(docker --context "$DOCKER_CONTEXT" run --rm --entrypoint sha256sum "${ENTRYWAY_RUNTIME_IMAGE:-$SANDBOX_PROJECT:local}" "${fixture_files[@]}")
[[ "$actual" == "$expected" ]] || { echo 'Candidate fixture image mismatch' >&2; exit 1; }
echo 'candidate-fixture-image=verified'
compose run --rm --no-deps configure
main_keyring_digest=$(main_keyring_hash)
compose exec -T entryway-postgres createdb -U authority_owner "$REGISTRY_BOOTSTRAP_DATABASE"
compose run --rm --no-deps --entrypoint node -e "REGISTRY_TEST_GATEWAY_IP=$gateway" configure tests/support/prepare-registry-bootstrap.mjs
compose up -d --no-deps --wait bootstrap-a bootstrap-b pds1 pds2
# The stock PDS runs the AiaB image, which carries none of Entryway's files, so the
# check runs in the configure container against the pds1 config volume.
compose run --rm --no-deps --entrypoint node -e SERVICE_CONFIG_PATH=/pds1-config/outbound-pds1.json -e PDS_ID=pds1 configure tests/support/check-pds-config.mjs
compose up -d --no-deps bootstrap-router
compose up -d --no-deps --wait entryway-ingress
compose run --rm --no-deps test node tests/atmosphere/pds-health-network.mjs
if [[ "$mode" == stock-check ]]; then
  compose run --rm --no-deps -e SERVICE_CONFIG_PATH=/config/bootstrap.json -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" test node tests/atmosphere/registry-stock-check.mjs
  exit 0
fi
if [[ "$mode" == skew ]]; then
  # Configuration skew between two serving nodes, on its own fresh authority.
  # Both nodes start from the same inputs; a later step changes one node's.
  compose stop bootstrap-a bootstrap-b
  export REGISTRY_BOOTSTRAP_DATABASE="registry_skew_$(date +%s)_$$"
  compose exec -T entryway-postgres createdb -U authority_owner "$REGISTRY_BOOTSTRAP_DATABASE"
  skew_compose() { docker --context "$DOCKER_CONTEXT" compose --project-name "$SANDBOX_PROJECT" "${base[@]}" "${registry[@]}" -f "$root/tests/atmosphere/stacks/registry-serving.yaml" -f "$root/tests/atmosphere/stacks/registry-skew.yaml" "$@"; }
  skew() { skew_compose run --rm --no-deps -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" test node tests/atmosphere/registry-skew.mjs "$@"; }
  # Stop one node and start it again with the inputs exported at this moment.
  roll() { skew_compose stop "$1" && skew_compose up -d --no-deps --wait "$1"; }
  skew_compose up -d --no-deps --wait bootstrap-a bootstrap-b
  skew_compose run --rm --no-deps -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" -e "REGISTRY_TEST_DATABASE_URL=postgresql://authority_owner@entryway-postgres/$REGISTRY_BOOTSTRAP_DATABASE" test node tests/atmosphere/registry-serving.mjs activate
  skew activation-stale
  roll bootstrap-a
  skew activation-one-restarted
  roll bootstrap-b
  skew activation-converged
  skew_compose run --rm --no-deps -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" test node tests/atmosphere/registry-serving.mjs verify
  # Verifier targets: an added origin leaves existing hosts alone; a changed
  # address list needs every node restarted, then policy, check, reauthorize.
  skew_compose run --rm --no-deps --entrypoint node configure tests/support/prepare-registry-skew.mjs
  export SKEW_B_TARGETS_FILE=/config/skew-registry-targets-added.json
  roll bootstrap-b
  skew policy-added-skewed
  export SKEW_A_TARGETS_FILE=/config/skew-registry-targets-added.json
  roll bootstrap-a
  skew policy-added-converged
  export SKEW_B_TARGETS_FILE=/config/skew-registry-targets-changed.json
  roll bootstrap-b
  skew policy-changed-skewed
  export SKEW_A_TARGETS_FILE=/config/skew-registry-targets-changed.json
  roll bootstrap-a
  skew policy-changed-converged
  skew policy-reauthorized
  # Health contacts: the node that records an incident uses the contacts it
  # loaded. One PDS is stopped briefly to open a real incident.
  pds_down() { skew_compose stop pds1; }
  pds_up() { skew_compose up -d --no-deps --wait pds1; }
  export SKEW_B_CONTACTS_FILE=/config/skew-health-contacts-changed.json
  roll bootstrap-b
  skew contacts-skewed
  pds_down
  skew contacts-skewed-incident
  pds_up
  skew contacts-skewed-recovered
  export SKEW_A_CONTACTS_FILE=/config/skew-health-contacts-changed.json
  roll bootstrap-a
  skew contacts-converged
  pds_down
  skew contacts-converged-incident
  pds_up
  skew contacts-converged-recovered
  # Registry keyring: add the new key and make it active (one node lags),
  # rewrap, then remove the old key (one node lags).
  export SKEW_B_KEYRING_FILE=/config/skew-registry-keyring-next.json
  roll bootstrap-b
  skew keyring-added-skewed
  # Every stored row still references the old key, so a node whose keyring
  # lacks it must refuse to start. A one-off, named container; nothing routes
  # to it, and it is removed whatever happens.
  early_name="$SANDBOX_PROJECT-skew-early-removal"
  early_log=$(mktemp -d)
  refused=0
  SKEW_B_KEYRING_FILE=/config/skew-registry-keyring-final.json timeout 60 \
    docker --context "$DOCKER_CONTEXT" compose --project-name "$SANDBOX_PROJECT" "${base[@]}" "${registry[@]}" -f "$root/tests/atmosphere/stacks/registry-serving.yaml" -f "$root/tests/atmosphere/stacks/registry-skew.yaml" \
    run --rm --no-deps --name "$early_name" bootstrap-b node dist/src/main.mjs > "$early_log/start.log" 2>&1 || refused=$?
  docker --context "$DOCKER_CONTEXT" rm --force "$early_name" >/dev/null 2>&1 || :
  early_ok=0
  if (( refused != 0 && refused != 124 )) && grep -q PdsRegistryKeyUnavailable "$early_log/start.log"; then early_ok=1; fi
  rm -rf "$early_log"
  (( early_ok == 1 )) || { echo 'code=EARLY_KEY_REMOVAL_NOT_REFUSED' >&2; exit 1; }
  echo 'early-key-removal=refused-at-start'
  skew keyring-lagging-withdrawn
  export SKEW_A_KEYRING_FILE=/config/skew-registry-keyring-next.json
  roll bootstrap-a
  skew keyring-added-converged
  export SKEW_B_KEYRING_FILE=/config/skew-registry-keyring-final.json
  roll bootstrap-b
  skew keyring-retired-skewed
  export SKEW_A_KEYRING_FILE=/config/skew-registry-keyring-final.json
  roll bootstrap-a
  skew keyring-retired-converged
  # The same key ID with other key bytes: only the fingerprint's check values
  # show it. Nothing is written through that node.
  export SKEW_B_KEYRING_FILE=/config/skew-registry-keyring-forged.json
  roll bootstrap-b
  skew keyring-same-id-skewed
  export SKEW_B_KEYRING_FILE=/config/skew-registry-keyring-final.json
  roll bootstrap-b
  skew keyring-same-id-converged
  exit 0
fi
compose run --rm --no-deps test node tests/atmosphere/registry-bootstrap-startup.mjs
compose run --rm --no-deps test node --experimental-test-module-mocks --test tests/atmosphere/registry-liveness.test.mjs
compose run --rm --no-deps -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" test node tests/atmosphere/registry-bootstrap.mjs
# Stop the processes that were sampling, then restart without a verifier so only
# the independent sweep can advance; restore the verifier for recovery.
compose stop bootstrap-a bootstrap-b
stale_compose up -d --no-deps --wait bootstrap-a bootstrap-b
compose run --rm --no-deps -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" test node tests/atmosphere/registry-stale.mjs stale
compose stop bootstrap-a bootstrap-b
compose up -d --no-deps --wait bootstrap-a bootstrap-b
compose run --rm --no-deps -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" test node tests/atmosphere/registry-stale.mjs recovery
# Use a second fresh authority because the earlier test deliberately supersedes
# the consumed verification policy. Both serving nodes use the same policy.
compose stop bootstrap-a bootstrap-b
export REGISTRY_BOOTSTRAP_DATABASE="registry_serving_$(date +%s)_$$"
compose exec -T entryway-postgres createdb -U authority_owner "$REGISTRY_BOOTSTRAP_DATABASE"
serving_compose() { docker --context "$DOCKER_CONTEXT" compose --project-name "$SANDBOX_PROJECT" "${base[@]}" "${registry[@]}" -f "$root/tests/atmosphere/stacks/registry-serving.yaml" "$@"; }
serving_compose up -d --no-deps --wait bootstrap-a bootstrap-b
serving_compose run --rm --no-deps -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" -e "REGISTRY_TEST_DATABASE_URL=postgresql://authority_owner@entryway-postgres/$REGISTRY_BOOTSTRAP_DATABASE" test node tests/atmosphere/registry-serving.mjs activate
# The shipped ingress follows /_readyz: it refuses while both nodes are stale
# bootstrap processes, then serves only from the one node that restarted.
docker --context "$DOCKER_CONTEXT" build --quiet --file "$root/ingress/Dockerfile" --tag "$ingress_image" "$root" >/dev/null
ingress_compose up -d --no-deps shipped-ingress
serving_compose run --rm --no-deps test node tests/atmosphere/registry-shipped-ingress.mjs stale
serving_compose stop bootstrap-a
serving_compose up -d --no-deps --wait bootstrap-a
serving_compose run --rm --no-deps test node tests/atmosphere/registry-shipped-ingress.mjs one-restarted
ingress_compose rm --force --stop shipped-ingress
serving_compose stop bootstrap-a bootstrap-b
serving_compose up -d --no-deps --wait bootstrap-a bootstrap-b
serving_compose run --rm --no-deps -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" test node tests/atmosphere/registry-serving.mjs verify
serving_compose up -d --no-deps --wait entryway-browser-client
serving_compose build browser
actual=$(docker --context "$DOCKER_CONTEXT" run --rm --entrypoint sha256sum "$SANDBOX_PROJECT-browser:local" "${fixture_files[@]}")
[[ "$actual" == "$expected" ]] || { echo 'Candidate browser fixture image mismatch' >&2; exit 1; }
echo 'candidate-browser-fixture-image=verified'
serving_compose run --rm --no-deps -e "REGISTRY_TEST_DATABASE_URL=postgresql://authority_owner@entryway-postgres/$REGISTRY_BOOTSTRAP_DATABASE" -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" browser node tests/atmosphere/registry-serving-browser.mjs

if [[ "$mode" == operator ]]; then
  serving_compose run --rm --no-deps -e SERVICE_CONFIG_PATH=/config/bootstrap.json -e "REGISTRY_TEST_ENTRYWAY_ORIGIN=$registry_origin" test node tests/atmosphere/registry-operator.mjs
fi

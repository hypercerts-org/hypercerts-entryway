#!/usr/bin/env bash
# Contributors: build the deployment image and start it from variables only,
# against a throwaway PostgreSQL. Rootless Docker locally, `default` in CI.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
source "$root/tests/support/rootless-docker.sh"
docker() { "$ENTRYWAY_DOCKER_BIN" --context "$DOCKER_CONTEXT" "$@"; }

owned="entryway-smoke-$$"
image="$owned:local"
network="$owned-network"
postgres="$owned-postgres"
entryway="$owned-entryway"
work=$(umask 077 && mktemp -d)
cleanup() {
  for container in "$entryway" "$postgres"; do
    docker rm --force "$container" >/dev/null 2>&1 || :
  done
  docker network rm "$network" >/dev/null 2>&1 || :
  docker image rm "$image" >/dev/null 2>&1 || :
  rm -rf "$work"
}
trap cleanup EXIT

# Request a path from inside the running container and print "status<TAB>body".
# The administrator password stays inside the container.
cat > "$work/request.mjs" <<'EOF'
const [, , path, admin] = process.argv;
const authorization = admin
  ? "Basic " + Buffer.from(`admin:${process.env.ADMIN_PASSWORD}`).toString("base64")
  : undefined;
try {
  const response = await fetch(`http://127.0.0.1:${process.env.PORT}${path}`, {
    headers: { authorization },
  });
  console.log(`${response.status}\t${await response.text()}`);
} catch {
  console.log("000\t");
}
EOF
request() {
  docker exec -i "$entryway" node --input-type=module - "$1" "${2:-}" < "$work/request.mjs"
}
# Wait until the path answers with any status.
await_request() {
  local deadline=$((SECONDS + 90)) reply
  until reply=$(request "$1") && [[ "$reply" != 000* ]]; do
    ((SECONDS < deadline)) || { echo "entryway-smoke: $1 did not answer in time" >&2; return 1; }
    sleep 1
  done
  printf '%s\n' "$reply"
}
step() { echo "entryway-smoke: $1"; }

step "build $image"
docker build --quiet --tag "$image" "$root" >/dev/null

step "generate secrets"
docker run --rm "$image" node scripts/generate-secrets.mjs > "$work/entryway.env" 2>/dev/null
cat >> "$work/entryway.env" <<EOF
OAUTH_ISSUER_URL=https://entryway.localhost
SERVICE_DID=did:web:entryway.localhost
OAUTH_CLIENT_URL=https://app.localhost
SERVICE_HANDLE_DOMAINS=.users.localhost
PLC_DIRECTORY_URL=https://plc.directory
DATABASE_BACKEND=postgresql
DEPLOYMENT_MODE=single-node
DATABASE_URL=postgresql://entryway:entryway@$postgres:5432/entryway
PDS_HEALTH_CONTACTS={"fleet":"ops@example.test","hosts":{}}
EOF

step "start PostgreSQL"
docker network create "$network" >/dev/null
docker run --detach --name "$postgres" --network "$network" \
  --env POSTGRES_USER=entryway --env POSTGRES_PASSWORD=entryway --env POSTGRES_DB=entryway \
  postgres:16.15-alpine3.24 >/dev/null
pg_deadline=$((SECONDS + 120))
until docker exec "$postgres" pg_isready --user entryway --dbname entryway >/dev/null 2>&1; do
  ((SECONDS < pg_deadline)) || { echo "entryway-smoke: PostgreSQL did not become ready" >&2; exit 1; }
  sleep 1
done

step "start Entryway from variables only"
docker run --detach --name "$entryway" --network "$network" --stop-timeout 20 \
  --env-file "$work/entryway.env" "$image" >/dev/null

step "1 liveness reports the bootstrap role"
health=$(await_request /_health)
[[ "$health" == 200$'\t'*'"role":"registry-bootstrap"'* ]] || { echo "entryway-smoke: unexpected /_health" >&2; exit 1; }

step "2 readiness returns ready"
[[ "$(await_request /_readyz)" == 200$'\t'* ]] || { echo "entryway-smoke: /_readyz is not ready" >&2; exit 1; }

step "3 the phase is bootstrap"
[[ "$(request /admin/pds-registry/phase admin)" == 200$'\t'*'"phase":"bootstrap"'* ]] || { echo "entryway-smoke: unexpected phase" >&2; exit 1; }

step "4 the registry keyring is configured"
[[ "$(request /admin/pds-registry/status admin)" == 200$'\t'*'"configured":true'* ]] || { echo "entryway-smoke: unexpected status" >&2; exit 1; }

step "5 the process runs as uid 1000 over 0600 files"
[[ "$(docker exec "$entryway" id -u)" == 1000 ]] || { echo "entryway-smoke: unexpected uid" >&2; exit 1; }
files=$(docker exec "$entryway" sh -c 'cd /run/entryway && ls -l | awk "NR > 1 { print \$1, \$NF }" | sort')
printf '%s\n' "$files" | grep -c . | grep -qx 2 || { echo "entryway-smoke: unexpected file count" >&2; exit 1; }
[[ "$files" == $'-rw------- PDS_HEALTH_CONTACTS\n-rw------- PDS_REGISTRY_KEYRING' ]] || { echo "entryway-smoke: unexpected files" >&2; exit 1; }

step "6 the process environment holds no content variable"
environment=$(docker exec "$entryway" sh -c "tr '\\0' '\\n' < /proc/1/environ")
for name in PDS_REGISTRY_KEYRING PDS_REGISTRY_TARGETS PDS_REGISTRY_CA PDS_HEALTH_CONTACTS; do
  ! grep -q "^$name=" <<< "$environment" || { echo "entryway-smoke: $name is still set" >&2; exit 1; }
done
grep -q '^PDS_REGISTRY_KEYRING_FILE=/run/entryway/PDS_REGISTRY_KEYRING$' <<< "$environment" || { echo "entryway-smoke: missing keyring file variable" >&2; exit 1; }

step "7 the image CA bundle loads"
loaded=$(docker exec -i "$entryway" sh -c 'set -eu; umask 077; printf "{}" > /run/entryway/smoke-targets.json; trap "rm -f /run/entryway/smoke-targets.json" EXIT; node --input-type=module -' <<'EOF'
const { loadPdsRegistryVerifier } = await import("/app/dist/src/pds/registry-targets.mjs");
const verifier = await loadPdsRegistryVerifier(
  "/run/entryway/smoke-targets.json",
  "/etc/ssl/certs/ca-certificates.crt",
);
if (!verifier) throw new Error("no verifier");
console.log("ca-loaded");
EOF
)
[[ "$loaded" == ca-loaded ]] || { echo "entryway-smoke: CA bundle did not load" >&2; exit 1; }

step "8 a stop completes"
docker stop "$entryway" >/dev/null
[[ "$(docker inspect --format '{{.State.ExitCode}}' "$entryway")" == 0 ]] || { echo "entryway-smoke: unexpected exit code" >&2; exit 1; }
last=$(docker logs "$entryway" 2>/dev/null | tail -n 1)
[[ "$last" == *'"event":"entryway.stopped"'*'"outcome":"complete"'* ]] || { echo "entryway-smoke: stop was not logged as complete" >&2; exit 1; }

step "9 a restart is ready again on the same database"
docker start "$entryway" >/dev/null
[[ "$(await_request /_readyz)" == 200$'\t'* ]] || { echo "entryway-smoke: /_readyz is not ready after restart" >&2; exit 1; }

step "10 two variables for one document are refused"
status=0
docker run --rm --env PDS_REGISTRY_TARGETS='{}' --env PDS_REGISTRY_TARGETS_FILE=/tmp/targets.json "$image" 2> "$work/conflict.err" || status=$?
[[ "$status" == 1 ]] || { echo "entryway-smoke: unexpected exit $status" >&2; exit 1; }
grep -qx 'PDS_REGISTRY_TARGETS and PDS_REGISTRY_TARGETS_FILE are both set' "$work/conflict.err" || { echo "entryway-smoke: unexpected conflict message" >&2; exit 1; }

step "passed"

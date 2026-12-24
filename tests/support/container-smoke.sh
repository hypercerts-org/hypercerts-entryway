#!/usr/bin/env bash
# Contributors: build the deployment image and start it from variables only,
# against a throwaway PostgreSQL. Rootless Docker locally, `default` in CI.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
source "$root/tests/support/rootless-docker.sh"
docker() { "$ENTRYWAY_DOCKER_BIN" --context "$DOCKER_CONTEXT" "$@"; }

owned="entryway-smoke-$$"
image="$owned:local"
ingress_image="$owned:ingress"
network="$owned-network"
postgres="$owned-postgres"
entryway="$owned-entryway"
whoami="$owned-whoami"
ingress="$owned-ingress"
ingress_range="$owned-ingress-range"
ingress_header="$owned-ingress-header"
ingress_header_untrusted="$owned-ingress-header-untrusted"
whoami_b="$owned-whoami-b"
ingress_pair="$owned-ingress-pair"
ingress_pair_range="$owned-ingress-pair-range"
ingress_pair_header="$owned-ingress-pair-header"
db_network="$owned-db-network"
front_network="$owned-front-network"
replica_a="$owned-replica-a"
replica_b="$owned-replica-b"
replicas_ingress="$owned-replicas-ingress"
request_loop="$owned-request-loop"
ingress_host="$ingress"
# Pinned helper images; the ingress proxy is tested against each in turn.
whoami_image="traefik/whoami:v1.10.2"
curl_image="curlimages/curl:8.14.1"
work=$(umask 077 && mktemp -d)
cleanup() {
  for container in "$entryway" "$postgres" "$whoami" "$ingress" "$ingress_range" "$ingress_header" "$ingress_header_untrusted" \
    "$whoami_b" "$ingress_pair" "$ingress_pair_range" "$ingress_pair_header" \
    "$replica_a" "$replica_b" "$replicas_ingress" "$request_loop"; do
    docker rm --force --volumes "$container" >/dev/null 2>&1 || :
  done
  for owned_network in "$network" "$db_network" "$front_network"; do
    docker network rm "$owned_network" >/dev/null 2>&1 || :
  done
  for owned_image in "$image" "$ingress_image"; do
    docker image rm "$owned_image" >/dev/null 2>&1 || :
  done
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
request_in() {
  local container=$1 path=$2 admin=${3:-}
  docker exec -i "$container" node --input-type=module - "$path" "$admin" < "$work/request.mjs"
}
request() { request_in "$entryway" "$@"; }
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
if ! docker run --rm "$image" node scripts/generate-secrets.mjs > "$work/entryway.env" 2>/dev/null; then
  echo "entryway-smoke: generate-secrets failed" >&2
  exit 1
fi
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
PDS_ROTATION_KEYS=smoke-host.primary=1111111111111111111111111111111111111111111111111111111111111111
EOF

step "start PostgreSQL"
docker network create "$network" >/dev/null
docker run --detach --name "$postgres" --network "$network" \
  --env POSTGRES_USER=entryway --env POSTGRES_PASSWORD=entryway --env POSTGRES_DB=entryway \
  postgres:18.7-trixie >/dev/null
pg_deadline=$((SECONDS + 120))
until docker exec "$postgres" pg_isready --host 127.0.0.1 --user entryway --dbname entryway >/dev/null 2>&1; do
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

step "3 the phase is bootstrap (XRPC admin endpoint)"
[[ "$(request /xrpc/org.hypercerts.entryway.admin.getAuthorityPhase admin)" == 200$'\t'*'"phase":"bootstrap"'* ]] || { echo "entryway-smoke: unexpected phase" >&2; exit 1; }

step "4 the registry keyring is configured and admin UI login renders"
[[ "$(request /xrpc/org.hypercerts.entryway.admin.getKeyringStatus admin)" == 200$'\t'*'"configured":true'* ]] || { echo "entryway-smoke: unexpected status" >&2; exit 1; }
[[ "$(request /admin/oauth/client-metadata.json)" == 200$'\t'*'"scope":"atproto"'* ]] || { echo "entryway-smoke: unexpected admin oauth metadata" >&2; exit 1; }
[[ "$(request /admin/login)" == 200$'\t'*'Continue with AT Protocol'* ]] || { echo "entryway-smoke: unexpected /admin/login" >&2; exit 1; }

step "5 the process runs as uid 1000 over 0600 files"
[[ "$(docker exec "$entryway" id -u)" == 1000 ]] || { echo "entryway-smoke: unexpected uid" >&2; exit 1; }
files=$(docker exec "$entryway" sh -c 'cd /run/entryway && stat -c "%A %n" * | sort')
printf '%s\n' "$files" | grep -c . | grep -qx 3 || { echo "entryway-smoke: unexpected file count" >&2; exit 1; }
[[ "$files" == $'-rw------- PDS_HEALTH_CONTACTS\n-rw------- PDS_REGISTRY_KEYRING\ndrwx------ rotation-keys' ]] || { echo "entryway-smoke: unexpected files" >&2; exit 1; }

key_listing=$(docker exec "$entryway" sh -c 'cd /run/entryway/rotation-keys && stat -c "%A %n" *')
[[ "$key_listing" == '-rw------- smoke-host.primary.key' ]] || { echo "entryway-smoke: unexpected rotation key files" >&2; exit 1; }
[[ "$(docker exec "$entryway" sh -c 'tr -d 1 < /run/entryway/rotation-keys/smoke-host.primary.key | wc -c')" == 0 ]] || { echo "entryway-smoke: unexpected rotation key content" >&2; exit 1; }

step "6 the process environment holds no content variable"
environment=$(docker exec "$entryway" sh -c "tr '\\0' '\\n' < /proc/1/environ")
for name in PDS_REGISTRY_KEYRING PDS_REGISTRY_TARGETS PDS_REGISTRY_CA PDS_HEALTH_CONTACTS PDS_ROTATION_KEYS; do
  ! grep -q "^$name=" <<< "$environment" || { echo "entryway-smoke: $name is still set" >&2; exit 1; }
done
grep -q '^PDS_REGISTRY_KEYRING_FILE=/run/entryway/PDS_REGISTRY_KEYRING$' <<< "$environment" || { echo "entryway-smoke: missing keyring file variable" >&2; exit 1; }
grep -q '^PDS_ROTATION_KEY_DIR=/run/entryway/rotation-keys$' <<< "$environment" || { echo "entryway-smoke: missing rotation key directory variable" >&2; exit 1; }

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
status=0
docker run --rm --env PDS_ROTATION_KEYS=smoke-host.primary=1 --env PDS_ROTATION_KEY_DIR=/tmp/keys "$image" 2> "$work/conflict.err" || status=$?
[[ "$status" == 1 ]] || { echo "entryway-smoke: unexpected exit $status" >&2; exit 1; }
grep -qx 'PDS_ROTATION_KEYS and PDS_ROTATION_KEY_DIR are both set' "$work/conflict.err" || { echo "entryway-smoke: unexpected rotation key conflict message" >&2; exit 1; }

step "11 the ingress CORS snippet is the documented one"
snippet() {
  local file=$1
  awk '/^\(atproto_cors\) \{$/ { on = 1 } on { print } on && /^\}$/ { exit }' "$file"
}
[[ -s "$root/ingress/Caddyfile" ]] || { echo "entryway-smoke: missing ingress/Caddyfile" >&2; exit 1; }
diff <(snippet "$root/docs/deployment-profiles.md") <(snippet "$root/ingress/Caddyfile") || { echo "entryway-smoke: the ingress snippet differs from the docs" >&2; exit 1; }

step "12 build $ingress_image"
docker build --quiet --file "$root/ingress/Dockerfile" --tag "$ingress_image" "$root" >/dev/null
docker run --detach --name "$whoami" --network "$network" "$whoami_image" >/dev/null
docker run --detach --name "$ingress" --network "$network" \
  --env PORT=8080 --env ENTRYWAY_UPSTREAM="$whoami:80" "$ingress_image" >/dev/null
# Send a request for a path through the ingress from a curl container on the
# same network, with any curl options before the path, and print the headers
# and the body.
through_ingress() {
  local arguments=("$@") path
  path="${arguments[-1]}"
  unset 'arguments[-1]'
  docker run --rm --network "$network" "$curl_image" --silent --show-error --dump-header - "${arguments[@]}" "http://$ingress_host:8080$path" | tr -d '\r' # NOSONAR: container-internal test network, no TLS endpoint
}
ingress_deadline=$((SECONDS + 60))
until through_ingress / >/dev/null 2>&1; do
  ((SECONDS < ingress_deadline)) || { echo "entryway-smoke: the ingress did not answer in time" >&2; exit 1; }
  sleep 1
done

step "13 the ingress answers preflights, forwards one client address and leaves other paths alone"
[[ "$(docker exec "$ingress" id -u)" == 10001 ]] || { echo "entryway-smoke: the ingress does not run as the unprivileged user" >&2; exit 1; }
preflight=$(through_ingress --request OPTIONS --header 'Origin: https://app.example.org' \
  --header 'Access-Control-Request-Method: GET' --header 'Access-Control-Request-Headers: DPoP' \
  --output /dev/null /xrpc/x)
grep -q '^HTTP/[^ ]* 204' <<< "$preflight" || { echo "entryway-smoke: unexpected preflight status" >&2; exit 1; }
grep -qi '^access-control-allow-origin: \*' <<< "$preflight" || { echo "entryway-smoke: preflight lacks the origin" >&2; exit 1; }
grep -qi '^access-control-allow-headers: DPoP' <<< "$preflight" || { echo "entryway-smoke: preflight does not echo DPoP" >&2; exit 1; }
proxied=$(through_ingress --header 'X-Forwarded-For: 198.51.100.7' /xrpc/x)
forwarded=$(grep -i '^X-Forwarded-For:' <<< "$proxied" || :)
[[ "$forwarded" == $'X-Forwarded-For: 198.51.100.7' ]] || { echo "entryway-smoke: the client address is not a single entry: ${forwarded%$'\n'}" >&2; exit 1; }
chained=$(through_ingress --header 'X-Forwarded-For: 198.51.100.7, 203.0.113.9' /xrpc/x)
forwarded=$(grep -i '^X-Forwarded-For:' <<< "$chained" || :)
[[ "$forwarded" == $'X-Forwarded-For: 203.0.113.9' ]] || { echo "entryway-smoke: the client address is not the last untrusted entry: ${forwarded%$'\n'}" >&2; exit 1; }
grep -qi '^access-control-expose-headers: ' <<< "$proxied" || { echo "entryway-smoke: /xrpc lacks the expose headers" >&2; exit 1; }
grep -qi '^access-control-allow-origin: ' <<< "$proxied" || { echo "entryway-smoke: /xrpc lacks the origin" >&2; exit 1; }
account=$(through_ingress /account)
grep -q '^HTTP/[^ ]* 200' <<< "$account" || { echo "entryway-smoke: /account was not proxied" >&2; exit 1; }
! grep -qi '^access-control-allow-origin: ' <<< "$account" || { echo "entryway-smoke: /account must not get CORS" >&2; exit 1; }

step "13b TRUSTED_PROXIES selects the trusted proxies"
docker run --detach --name "$ingress_range" --network "$network" \
  --env PORT=8080 --env ENTRYWAY_UPSTREAM="$whoami:80" --env TRUSTED_PROXIES=203.0.113.0/24 "$ingress_image" >/dev/null
ingress_host="$ingress_range"
range_deadline=$((SECONDS + 60))
until response=$(through_ingress / 2>/dev/null) && grep -q '^HTTP/[^ ]* 200' <<< "$response"; do
  ((SECONDS < range_deadline)) || { echo "entryway-smoke: the TRUSTED_PROXIES ingress did not answer in time" >&2; exit 1; }
  sleep 1
done
untrusted=$(through_ingress --header 'X-Forwarded-For: 198.51.100.7, 203.0.113.9' /xrpc/x)
forwarded=$(grep -i '^X-Forwarded-For:' <<< "$untrusted" || :)
[[ "$forwarded" == 'X-Forwarded-For: '* && "$forwarded" != *198.51.100.7* && "$forwarded" != *203.0.113.9* && "$forwarded" != *,* ]] || { echo "entryway-smoke: an untrusted client chose the forwarded address: ${forwarded%$'\n'}" >&2; exit 1; }
ingress_host="$ingress"

step "13c CLIENT_IP_HEADERS selects the client-IP header"
docker run --detach --name "$ingress_header" --network "$network" \
  --env PORT=8080 --env ENTRYWAY_UPSTREAM="$whoami:80" --env CLIENT_IP_HEADERS=X-Real-IP "$ingress_image" >/dev/null
ingress_host="$ingress_header"
header_deadline=$((SECONDS + 60))
until response=$(through_ingress / 2>/dev/null) && grep -q '^HTTP/[^ ]* 200' <<< "$response"; do
  ((SECONDS < header_deadline)) || { echo "entryway-smoke: the CLIENT_IP_HEADERS ingress did not answer in time" >&2; exit 1; }
  sleep 1
done
real_ip=$(through_ingress --header 'X-Real-IP: 198.51.100.8' --header 'X-Forwarded-For: 203.0.113.9' /xrpc/x)
forwarded=$(grep -i '^X-Forwarded-For:' <<< "$real_ip" || :)
[[ "$forwarded" == $'X-Forwarded-For: 198.51.100.8' ]] || { echo "entryway-smoke: CLIENT_IP_HEADERS did not select X-Real-IP: ${forwarded%$'\n'}" >&2; exit 1; }
docker run --detach --name "$ingress_header_untrusted" --network "$network" \
  --env PORT=8080 --env ENTRYWAY_UPSTREAM="$whoami:80" --env TRUSTED_PROXIES=203.0.113.0/24 --env CLIENT_IP_HEADERS=X-Real-IP "$ingress_image" >/dev/null
ingress_host="$ingress_header_untrusted"
header_untrusted_deadline=$((SECONDS + 60))
until response=$(through_ingress / 2>/dev/null) && grep -q '^HTTP/[^ ]* 200' <<< "$response"; do
  ((SECONDS < header_untrusted_deadline)) || { echo "entryway-smoke: the untrusted CLIENT_IP_HEADERS ingress did not answer in time" >&2; exit 1; }
  sleep 1
done
untrusted_real=$(through_ingress --header 'X-Real-IP: 198.51.100.8' /xrpc/x)
forwarded=$(grep -i '^X-Forwarded-For:' <<< "$untrusted_real" || :)
[[ "$forwarded" == 'X-Forwarded-For: '* && "$forwarded" != *198.51.100.8* && "$forwarded" != *,* ]] || { echo "entryway-smoke: an untrusted client forged X-Real-IP: ${forwarded%$'\n'}" >&2; exit 1; }
ingress_host="$ingress"

step "14 the ingress proxies Entryway's readiness"
docker rm --force "$ingress" >/dev/null
docker run --detach --name "$ingress" --network "$network" \
  --env PORT=8080 --env ENTRYWAY_UPSTREAM="$entryway:3000" "$ingress_image" >/dev/null
ready_deadline=$((SECONDS + 60))
until response=$(through_ingress /_readyz 2>/dev/null) && grep -q '^HTTP/[^ ]* 200' <<< "$response"; do
  ((SECONDS < ready_deadline)) || { echo "entryway-smoke: /_readyz through the ingress is not ready" >&2; exit 1; }
  sleep 1
done

step "14b the longest UCAN container reaches Entryway through the ingress"
container_length=$(docker exec "$entryway" node --input-type=module --eval \
  'console.log((await import("/app/dist/src/http/ucan/container.js")).MAX_CONTAINER_LENGTH)')
[[ "$container_length" =~ ^[0-9]+$ ]] || { echo "entryway-smoke: the image has no container limit" >&2; exit 1; }
# Beside the headers that a browser or a tool adds. Entryway reads no credential
# here, so the answer says only whether the request arrived.
longest=$(through_ingress --header "Authorization: Bearer $(printf "%${container_length}s" | tr ' ' A)" \
  --header "Cookie: session=$(printf '%2000s' | tr ' ' s)" --header 'Accept-Language: en-GB,en;q=0.9' /_readyz)
grep -q '^HTTP/[^ ]* 200' <<< "$longest" || { echo "entryway-smoke: the longest container did not arrive: $(head -n 1 <<< "$longest")" >&2; exit 1; }

step "15 the ingress balances over two upstreams"
docker run --detach --name "$whoami_b" --network "$network" "$whoami_image" >/dev/null
# Start an ingress over both whoami upstreams with round-robin balancing and
# any extra options, and wait until it answers 200.
start_pair_ingress() {
  local name=$1 deadline=$((SECONDS + 60)) response
  shift
  docker run --detach --name "$name" --network "$network" --env PORT=8080 \
    --env ENTRYWAY_UPSTREAM="$whoami:80 $whoami_b:80" --env ENTRYWAY_LB_POLICY=round_robin "$@" "$ingress_image" >/dev/null
  ingress_host="$name"
  until response=$(through_ingress / 2>/dev/null) && grep -q '^HTTP/[^ ]* 200' <<< "$response"; do
    ((SECONDS < deadline)) || { echo "entryway-smoke: the two-upstream ingress $name did not answer in time" >&2; return 1; }
    sleep 1
  done
}
# Send four requests in one curl run and print one line per response:
# "<status> <whoami hostname>".
four_replies() {
  through_ingress "http://$ingress_host:8080/" "http://$ingress_host:8080/" "http://$ingress_host:8080/" / 2>/dev/null | awk '/^HTTP\// { status = $2 } /^Hostname: / { print status, $2 }' # NOSONAR: container-internal test network, no TLS endpoint
}
start_pair_ingress "$ingress_pair"
distinct=$(four_replies | awk '{ print $2 }' | sort -u | grep -c . || :)
[[ "$distinct" == 2 ]] || { echo "entryway-smoke: four requests reached $distinct upstreams" >&2; exit 1; }

step "16 forged client addresses are ignored with two upstreams"
for chain in '198.51.100.7|198.51.100.7' '198.51.100.7, 203.0.113.9|203.0.113.9'; do
  forwarded=$(through_ingress --header "X-Forwarded-For: ${chain%|*}" /xrpc/x | grep -i '^X-Forwarded-For:' || :)
  [[ "$forwarded" == "X-Forwarded-For: ${chain#*|}" ]] || { echo "entryway-smoke: two upstreams forwarded ${forwarded%$'\n'}" >&2; exit 1; }
done
start_pair_ingress "$ingress_pair_range" --env TRUSTED_PROXIES=203.0.113.0/24
forwarded=$(through_ingress --header 'X-Forwarded-For: 198.51.100.7, 203.0.113.9' /xrpc/x | grep -i '^X-Forwarded-For:' || :)
[[ "$forwarded" == 'X-Forwarded-For: '* && "$forwarded" != *198.51.100.7* && "$forwarded" != *203.0.113.9* && "$forwarded" != *,* ]] || { echo "entryway-smoke: two upstreams let an untrusted client choose: ${forwarded%$'\n'}" >&2; exit 1; }
start_pair_ingress "$ingress_pair_header" --env CLIENT_IP_HEADERS=X-Real-IP
forwarded=$(through_ingress --header 'X-Real-IP: 198.51.100.8' --header 'X-Forwarded-For: 203.0.113.9' /xrpc/x | grep -i '^X-Forwarded-For:' || :)
[[ "$forwarded" == 'X-Forwarded-For: 198.51.100.8' ]] || { echo "entryway-smoke: two upstreams did not select X-Real-IP: ${forwarded%$'\n'}" >&2; exit 1; }
ingress_host="$ingress_pair"

step "17 a stopped upstream is withdrawn"
survivor=$(docker inspect --format '{{.Config.Hostname}}' "$whoami")
docker stop "$whoami_b" >/dev/null
only_survivor="200 $survivor"$'\n'"200 $survivor"$'\n'"200 $survivor"$'\n'"200 $survivor"
withdraw_deadline=$((SECONDS + 8))
until [[ "$(four_replies)" == "$only_survivor" ]]; do
  ((SECONDS < withdraw_deadline)) || { echo "entryway-smoke: the stopped upstream was not withdrawn in time" >&2; exit 1; }
done
[[ "$(four_replies)" == "$only_survivor" ]] || { echo "entryway-smoke: the stopped upstream answered again" >&2; exit 1; }

step "18 with no upstream the ingress refuses with a retry hint"
docker stop "$whoami" >/dev/null
unavailable='{"error":"ServiceUnavailable","message":"The service is temporarily unavailable. Check https://certified.instatus.com for current status."}'
# A request already dispatched to a just-stopped upstream may still end in 502;
# once both are withdrawn, the ingress answers 503 itself.
refusal_deadline=$((SECONDS + 15))
until refused=$(through_ingress /xrpc/x) && grep -q '^HTTP/[^ ]* 503' <<< "$refused"; do
  ((SECONDS < refusal_deadline)) || { echo "entryway-smoke: the refusal is not a 503: $(head -n 1 <<< "$refused")" >&2; exit 1; }
done
grep -qx 'Retry-After: 2' <<< "$refused" || { echo "entryway-smoke: the refusal lacks Retry-After: 2" >&2; exit 1; }
grep -qx 'Cache-Control: no-store' <<< "$refused" || { echo "entryway-smoke: the refusal may be cached" >&2; exit 1; }
[[ "$(tail -n 1 <<< "$refused")" == "$unavailable" ]] || { echo "entryway-smoke: unexpected refusal body" >&2; exit 1; }
grep -qx 'Access-Control-Allow-Origin: \*' <<< "$refused" || { echo "entryway-smoke: the /xrpc refusal lacks the origin" >&2; exit 1; }
grep -qi '^access-control-expose-headers: ' <<< "$refused" || { echo "entryway-smoke: the /xrpc refusal lacks the expose headers" >&2; exit 1; }
refused=$(through_ingress /account)
grep -q '^HTTP/[^ ]* 503' <<< "$refused" || { echo "entryway-smoke: the /account refusal is not a 503" >&2; exit 1; }
! grep -qi '^access-control-allow-origin: ' <<< "$refused" || { echo "entryway-smoke: the /account refusal must not get CORS" >&2; exit 1; }
preflight=$(through_ingress --request OPTIONS --header 'Origin: https://app.example.org' \
  --header 'Access-Control-Request-Method: GET' --output /dev/null /xrpc/x)
grep -q '^HTTP/[^ ]* 204' <<< "$preflight" || { echo "entryway-smoke: no preflight without upstreams" >&2; exit 1; }

step "18b browsers get the unavailable page with the renderer's policy"
# Check the page refusal for a path; the second argument says whether CORS is expected.
check_page_refusal() {
  local path=$1 cors=$2 page
  page=$(through_ingress --header 'Accept: text/html,application/xhtml+xml' "$path")
  grep -q '^HTTP/[^ ]* 503' <<< "$page" || { echo "entryway-smoke: the $path page is not a 503" >&2; exit 1; }
  grep -qx 'Retry-After: 2' <<< "$page" || { echo "entryway-smoke: the $path page lacks Retry-After: 2" >&2; exit 1; }
  grep -qx 'Cache-Control: no-store' <<< "$page" || { echo "entryway-smoke: the $path page may be cached" >&2; exit 1; }
  grep -qi '^content-type: text/html' <<< "$page" || { echo "entryway-smoke: the $path page is not HTML" >&2; exit 1; }
  grep -qx "Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" <<< "$page" || { echo "entryway-smoke: the $path page has an unexpected policy" >&2; exit 1; }
  grep -qx 'Referrer-Policy: same-origin' <<< "$page" || { echo "entryway-smoke: the $path page lacks Referrer-Policy" >&2; exit 1; }
  grep -qx 'X-Content-Type-Options: nosniff' <<< "$page" || { echo "entryway-smoke: the $path page lacks nosniff" >&2; exit 1; }
  grep -qF 'https://certified.instatus.com' <<< "$page" || { echo "entryway-smoke: the $path page lacks the status link" >&2; exit 1; }
  grep -qF 'aria-label="Certified"' <<< "$page" || { echo "entryway-smoke: the $path page lacks the wordmark" >&2; exit 1; }
  ! grep -qiF '<script' <<< "$page" || { echo "entryway-smoke: the $path page carries a script" >&2; exit 1; }
  ! grep -qiF 'not started' <<< "$page" || { echo "entryway-smoke: the $path page claims the request was not started" >&2; exit 1; }
  if [[ "$cors" == cors ]]; then
    grep -qx 'Access-Control-Allow-Origin: \*' <<< "$page" || { echo "entryway-smoke: the $path page lacks the origin" >&2; exit 1; }
  else
    ! grep -qi '^access-control-allow-origin: ' <<< "$page" || { echo "entryway-smoke: the $path page must not get CORS" >&2; exit 1; }
  fi
}
check_page_refusal /xrpc/x cors
check_page_refusal /account none
[[ "$(through_ingress --header 'Accept: application/json' /account | tail -n 1)" == "$unavailable" ]] || { echo "entryway-smoke: API clients no longer get the JSON refusal" >&2; exit 1; }

step "19 a sticky balancing policy is refused"
status=0
docker run --rm --env PORT=8080 --env ENTRYWAY_UPSTREAM=x:1 --env ENTRYWAY_LB_POLICY=ip_hash "$ingress_image" 2> "$work/policy.err" || status=$?
[[ "$status" == 1 ]] || { echo "entryway-smoke: unexpected ingress exit $status" >&2; exit 1; }
[[ "$(cat "$work/policy.err")" == 'ENTRYWAY_LB_POLICY must be least_conn or round_robin' ]] || { echo "entryway-smoke: unexpected policy message" >&2; exit 1; }

source "$root/tests/support/container-smoke-multi-node.sh"

step "passed"

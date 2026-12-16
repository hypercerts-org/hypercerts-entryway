# Contributors: the multi-node steps of the image smoke check. Two Entryway
# replicas share one PostgreSQL database behind the shipped ingress, which
# balances round-robin. tests/support/container-smoke.sh sources this file
# after its own steps and provides the names, images and helpers used here.
[[ "${BASH_SOURCE[0]}" != "$0" ]] || { echo "Source this file from tests/support/container-smoke.sh" >&2; exit 1; }

# Print the current time in epoch milliseconds; containers share this clock.
now_ms() { local micros=${EPOCHREALTIME//[.,]/}; printf '%s\n' "${micros%???}"; }
# A missing start line prints nothing and succeeds, so the callers' own checks
# report it.
started_line() {
  local container=$1
  docker logs "$container" 2>/dev/null | { grep '"event":"entryway.started"' || true; } | tail -n 1
}
instance_of() {
  local container=$1
  started_line "$container" | sed -n 's/.*"instanceId":"\([^"]*\)".*/\1/p'
}
await_ready() {
  local container=$1 deadline=$((SECONDS + 90))
  until [[ "$(request_in "$container" /_readyz)" == 200$'\t'* ]]; do
    ((SECONDS < deadline)) || { echo "entryway-smoke: $container did not become ready" >&2; return 1; }
    sleep 1
  done
}
# Send four requests through the ingress and print each response's instance ID.
ingress_instances() {
  docker run --rm --network "$front_network" "$curl_image" --silent --write-out '%header{x-entryway-instance}\n' --output /dev/null --output /dev/null --output /dev/null --output /dev/null "http://$replicas_ingress:8080/admin/login" "http://$replicas_ingress:8080/admin/login" "http://$replicas_ingress:8080/admin/login" "http://$replicas_ingress:8080/admin/login" # NOSONAR: container-internal test network, no TLS endpoint
}
await_through_ingress() {
  local instance=$1 deadline=$((SECONDS + 15))
  until [[ "$(ingress_instances)" == *"$instance"* ]]; do
    ((SECONDS < deadline)) || { echo "entryway-smoke: the ingress does not reach $instance" >&2; return 1; }
    sleep 1
  done
}

# Request loop: send GET /admin/login twice, then an unauthenticated POST to
# the registry twice, in turn, so each of two round-robin upstreams receives
# both methods; about ten per second, and print one JSON line per response with
# the time it arrived.
cat > "$work/loop.mjs" <<'EOF'
const [, , host, seconds] = process.argv;
const end = Date.now() + Number(seconds) * 1000;
for (let count = 0; Date.now() < end; count++) {
  const post = count % 4 >= 2;
  const sent = Date.now();
  const method = post ? "POST" : "GET";
  const line = { t: 0, method, status: 0, instance: null, retryAfter: null };
  try {
    const response = await fetch(`http://${host}:8080${post ? "/admin/pds-registry/hosts" : "/admin/login"}`, {
      method,
      ...(post && { headers: { "content-type": "application/json" }, body: "{}" }),
      signal: AbortSignal.timeout(10_000),
    });
    await response.arrayBuffer();
    line.status = response.status;
    line.instance = response.headers.get("x-entryway-instance");
    line.retryAfter = response.headers.get("retry-after");
  } catch {
    // A failed request keeps status 0.
  }
  line.t = Date.now();
  console.log(JSON.stringify(line));
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, sent + 100 - Date.now())));
}
EOF
# Evaluator: apply the accepted bound for one fault to the loop's lines and
# print one message per violated clause.
cat > "$work/evaluate.mjs" <<'EOF'
const { readFileSync } = require("node:fs");
const [, name, triggerText, instance, recoveryText] = process.argv;
const trigger = Number(triggerText);
const recovery = recoveryText ? Number(recoveryText) : Infinity;
const lines = readFileSync(0, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const settled = lines.filter((line) => line.t > trigger + 8000 && line.t <= recovery);
const failed = (line) => [0, 502, 504].includes(line.status);
// The ingress can write a request that is not a GET to a connection the
// stopping replica closes in the same instant. The replica never received it
// and the ingress does not resend it, so one such 502 up to a second after the
// stop is accepted; any other 502 is not.
const unstarted = (line) => line.status === 502 && line.instance === null && line.method !== "GET" && line.t >= trigger && line.t <= trigger + 1000;
const rejoined = (match) => lines.some((line) => line.t > recovery && line.t <= recovery + 10_000 && match(line));
const clauses = {
  graceful: {
    "a request failed with 502, 504 or no response": lines.some((line) => failed(line) && !unstarted(line)) || lines.filter(unstarted).length > 1,
    "a 503 lacks Retry-After": lines.some((line) => line.status === 503 && !line.retryAfter),
    "a 503 or the stopped replica answered after 8 s": settled.some((line) => line.status === 503 || line.instance === instance),
  },
  kill: {
    "more than one request failed": lines.filter(failed).length > 1,
    "a failure or the killed replica answered after 8 s": settled.some((line) => line.status === 0 || line.status >= 500 || line.instance === instance),
  },
  unready: {
    "the unready replica answered after 8 s": settled.some((line) => line.instance === instance),
    "the replica did not rejoin within 10 s": !rejoined((line) => line.instance === instance),
  },
  "none-ready": {
    "a response other than the ingress's 503 with Retry-After: 2": settled.some((line) => line.status !== 503 || line.retryAfter !== "2" || line.instance !== null),
    "no request succeeded within 10 s of recovery": !rejoined((line) => line.status > 0 && line.status < 500),
  },
}[name];
clauses["the loop ended before the bound could be checked"] = settled.length === 0;
const violated = Object.keys(clauses).filter((clause) => clauses[clause]);
for (const clause of violated) console.error(`entryway-smoke: ${name}: ${clause}`);
if (name === "graceful" && violated.length === 0 && lines.some(unstarted)) console.log("entryway-smoke: one request that had not started failed at the stop");
process.exit(violated.length === 0 ? 0 : 1);
EOF
loop_pid=""
loop_file=""
# Start the loop for a case and wait for its first response.
start_loop() {
  local case_name=$1 seconds=$2
  loop_file="$work/$case_name.jsonl"
  docker run -i --rm --name "$request_loop" --network "$front_network" "$image" \
    node --input-type=module - "$replicas_ingress" "$seconds" < "$work/loop.mjs" > "$loop_file" &
  loop_pid=$!
  await_loop_past 0
}
# Wait until the loop has recorded a response after the given time.
await_loop_past() {
  local after=$1 deadline=$((SECONDS + 30)) last pattern='^\{"t":([0-9]+)'
  until last=$(tail -n 1 "$loop_file" 2>/dev/null) && [[ "$last" =~ $pattern ]] && ((BASH_REMATCH[1] > after)); do
    ((SECONDS < deadline)) || { echo "entryway-smoke: the request loop stalled" >&2; return 1; }
    sleep 1
  done
}
# Wait for the loop to finish and apply the bound: case, fault time, instance
# ID and, where the fault is repaired, the repair time.
evaluate_loop() {
  wait "$loop_pid" || { echo "entryway-smoke: the request loop failed" >&2; return 1; }
  docker run -i --rm "$image" node -e "$(cat "$work/evaluate.mjs")" "$@" < "$loop_file"
}

step "20 two replicas start together on an empty database"
docker network create "$db_network" >/dev/null
docker network create "$front_network" >/dev/null
docker network connect "$db_network" "$postgres"
docker exec "$postgres" createdb --username entryway entryway_multi
for replica in "$replica_a" "$replica_b"; do
  docker create --name "$replica" --network "$front_network" --stop-timeout 20 --env-file "$work/entryway.env" \
    --env DEPLOYMENT_MODE=multi-node --env DATABASE_URL="postgresql://entryway:entryway@$postgres:5432/entryway_multi" \
    "$image" >/dev/null
  # PostgreSQL is reachable only through this network, so disconnecting one
  # replica from it makes only that replica unready.
  docker network connect "$db_network" "$replica"
done
docker start "$replica_a" "$replica_b" >/dev/null
await_ready "$replica_a"
await_ready "$replica_b"

step "21 each replica logs its own identity"
for replica in "$replica_a" "$replica_b"; do
  line=$(started_line "$replica")
  [[ "$line" == *'"deploymentMode":"multi-node"'* && "$line" =~ \"hostname\":\"[^\"]+\" && "$line" == *'"fingerprint":{"digest":"'* ]] || { echo "entryway-smoke: unexpected start line for $replica" >&2; exit 1; }
done
id_a=$(instance_of "$replica_a")
id_b=$(instance_of "$replica_b")
[[ -n "$id_a" && -n "$id_b" && "$id_a" != "$id_b" ]] || { echo "entryway-smoke: the replicas do not have distinct instance IDs" >&2; exit 1; }

# Evaluator: standard input is the /_ready response line (status, a tab, the
# body) and the replica's start line. Print the fingerprint digest, or fail
# with a fixed message; never print the body.
cat > "$work/ready.mjs" <<'EOF'
const { readFileSync } = require("node:fs");
const { isDeepStrictEqual } = require("node:util");
const text = readFileSync(0, "utf8");
const split = text.indexOf("\n");
const response = text.slice(0, split);
let start, status, body;
try {
  start = JSON.parse(text.slice(split + 1).trim());
  const tab = response.indexOf("\t");
  status = response.slice(0, tab);
  body = JSON.parse(response.slice(tab + 1));
} catch {
  console.error("unexpected /_ready input");
  process.exit(1);
}
const check = /^[0-9a-f]{12}$/;
const { fingerprint } = body;
let ok = false;
try {
  ok =
  status === "200" &&
  isDeepStrictEqual(body.instance, {
    instanceId: start.instanceId,
    deploymentMode: "multi-node",
    hostname: start.hostname,
  }) &&
  isDeepStrictEqual(Object.keys(body), ["instance", "fingerprint", "authorityPhase"]) &&
  isDeepStrictEqual(fingerprint, start.fingerprint) &&
  fingerprint.authority === "bootstrap" &&
  body.authorityPhase.phase === "bootstrap" &&
  fingerprint.schema.backend === "postgresql" &&
  /^\d+\.\d+\.\d+/.test(fingerprint.application.version) &&
  check.test(fingerprint.secrets.dpop) &&
  check.test(fingerprint.secrets.session) &&
  fingerprint.secrets.dpop !== fingerprint.secrets.session &&
  isDeepStrictEqual(Object.keys(fingerprint.keyring.keyChecks), fingerprint.keyring.keyIds) &&
  Object.values(fingerprint.keyring.keyChecks).every((value) => check.test(value));
} catch {
  // A missing member leaves ok false.
}
if (!ok) {
  console.error("unexpected /_ready body");
  process.exit(1);
}
console.log(fingerprint.digest);
EOF
step "22 /_ready identifies each replica to the administrator only"
digests=()
for replica in "$replica_a" "$replica_b"; do
  [[ "$(request_in "$replica" /_ready)" == 401$'\t'* ]] || { echo "entryway-smoke: /_ready answered $replica without credentials" >&2; exit 1; }
  digest=$(printf '%s\n%s\n' "$(request_in "$replica" /_ready admin)" "$(started_line "$replica")" \
    | docker run -i --rm "$image" node -e "$(cat "$work/ready.mjs")") \
    || { echo "entryway-smoke: unexpected /_ready from $replica" >&2; exit 1; }
  digests+=("$digest")
done
[[ "${digests[0]}" == "${digests[1]}" ]] || { echo "entryway-smoke: the replicas report different configuration fingerprints" >&2; exit 1; }

# Evaluator: standard input is three parts separated by NUL bytes: the
# environment file, a /_ready response line and a container log. It prints one
# variable name per failed check and never a secret, a check value, the body or
# a log line.
cat > "$work/leaks.mjs" <<'EOF'
const { createHash, createHmac } = require("node:crypto");
const { readFileSync } = require("node:fs");
const parts = readFileSync(0, "utf8").split("\0");
if (parts.length !== 3) {
  console.log("input");
  process.exit(1);
}
const [environmentText, response, log] = parts;
const environment = new Map();
for (const line of environmentText.split("\n")) {
  const at = line.indexOf("=");
  if (at > 0) environment.set(line.slice(0, at), line.slice(at + 1));
}
let body, started, keyring, jwk, contacts;
try {
  body = JSON.parse(response.slice(response.indexOf("\t") + 1));
  started = JSON.parse(
    log.split("\n").filter((line) => line.includes('"event":"entryway.started"')).at(-1),
  );
} catch {
  console.log("input");
  process.exit(1);
}
const text = response + log;
const failures = [];
for (const name of ["PLC_ROTATION_KEY_HEX", "OAUTH_DPOP_SECRET", "BETTER_AUTH_SECRET", "ADMIN_PASSWORD", "JWT_SIGNING_KEY_JWK", "PDS_REGISTRY_KEYRING", "PDS_HEALTH_CONTACTS"])
  if (!environment.get(name)) failures.push(name);
if (failures.length) {
  console.log(failures.join("\n"));
  process.exit(1);
}
try {
  keyring = JSON.parse(environment.get("PDS_REGISTRY_KEYRING"));
  jwk = JSON.parse(environment.get("JWT_SIGNING_KEY_JWK"));
  contacts = JSON.parse(environment.get("PDS_HEALTH_CONTACTS"));
} catch {
  console.log("environment file");
  process.exit(1);
}
const fail = (name) => {
  if (!failures.includes(name)) failures.push(name);
};
for (const name of ["PLC_ROTATION_KEY_HEX", "OAUTH_DPOP_SECRET", "BETTER_AUTH_SECRET", "ADMIN_PASSWORD"])
  if (text.includes(environment.get(name))) fail(name);
if (jwk.d && text.includes(jwk.d)) fail("JWT_SIGNING_KEY_JWK");
for (const [id, encoded] of Object.entries(keyring.keys)) {
  const key = Buffer.from(encoded, "base64");
  for (const form of [encoded, key.toString("hex"), key.toString("base64url")])
    if (text.includes(form)) fail("PDS_REGISTRY_KEYRING");
  const value = createHmac("sha256", key)
    .update(`entryway:config-fingerprint:keyring-check:v1:${id}`)
    .digest("hex")
    .slice(0, 12);
  const reported = body.fingerprint.keyring.keyChecks[id];
  if (
    reported !== value ||
    started.fingerprint.keyring.keyChecks[id] !== value ||
    encoded.includes(value) ||
    key.toString("hex").includes(value) ||
    value === createHash("sha256").update(key).digest("hex").slice(0, 12)
  )
    fail("PDS_REGISTRY_KEYRING");
}
const fleet = contacts.fleet;
if (fleet && text.includes(fleet)) fail("PDS_HEALTH_CONTACTS");
for (const [variable, name] of [["OAUTH_DPOP_SECRET", "dpop"], ["BETTER_AUTH_SECRET", "session"]]) {
  const secret = environment.get(variable);
  const value = createHmac("sha256", secret)
    .update(`entryway:config-fingerprint:secret-check:v1:${name}`)
    .digest("hex")
    .slice(0, 12);
  if (
    body.fingerprint.secrets[name] !== value ||
    started.fingerprint.secrets[name] !== value ||
    secret.toLowerCase().includes(value) ||
    value === createHash("sha256").update(secret).digest("hex").slice(0, 12)
  )
    fail(variable);
}
if (failures.length) {
  console.log(failures.join("\n"));
  process.exit(1);
}
EOF
step "22b neither the start log nor /_ready carries a secret"
for replica in "$replica_a" "$replica_b"; do
  { cat "$work/entryway.env"; printf '\0'; request_in "$replica" /_ready admin; printf '\0'; docker logs "$replica" 2>&1; } \
    | docker run -i --rm "$image" node -e "$(cat "$work/leaks.mjs")" \
    || { echo "entryway-smoke: a secret check failed for $replica" >&2; exit 1; }
done

step "23 the ingress reaches both replicas without affinity"
docker run --detach --name "$replicas_ingress" --network "$front_network" --env PORT=8080 \
  --env ENTRYWAY_UPSTREAM="$replica_a:3000 $replica_b:3000" --env ENTRYWAY_LB_POLICY=round_robin "$ingress_image" >/dev/null
await_through_ingress "$id_a"
[[ "$(ingress_instances | sort -u)" == "$(printf '%s\n' "$id_a" "$id_b" | sort)" ]] || { echo "entryway-smoke: four requests did not reach both replicas" >&2; exit 1; }

step "24 a graceful stop of one replica fails over cleanly"
start_loop graceful 15
trigger=$(now_ms)
docker stop "$replica_a" >/dev/null
stop_ms=$(($(now_ms) - trigger))
evaluate_loop graceful "$trigger" "$id_a"
# On a failed stop check, print the exit code, the stop time and the replica's
# lifecycle log lines before the failure message.
stop_diagnostics() {
  echo "entryway-smoke: exit code $exit_code, docker stop took $stop_ms ms" >&2
  docker logs "$replica_a" 2>&1 | { grep '"event":"entryway\.' || true; } >&2
}
exit_code=$(docker inspect --format '{{.State.ExitCode}}' "$replica_a")
[[ "$exit_code" == 0 ]] || { stop_diagnostics; echo "entryway-smoke: the replica exited with an error" >&2; exit 1; }
[[ "$(docker logs "$replica_a" 2>/dev/null | tail -n 1)" == *'"event":"entryway.stopped"'*'"outcome":"complete"'* ]] || { stop_diagnostics; echo "entryway-smoke: the replica stop was not logged as complete" >&2; exit 1; }

step "25 a restarted replica rejoins with a new identity"
docker start "$replica_a" >/dev/null
await_ready "$replica_a"
id_a2=$(instance_of "$replica_a")
[[ -n "$id_a2" && "$id_a2" != "$id_a" && "$id_a2" != "$id_b" ]] || { echo "entryway-smoke: the restarted replica kept an old identity" >&2; exit 1; }
await_through_ingress "$id_a2"

step "26 a killed replica is withdrawn"
start_loop kill 15
trigger=$(now_ms)
docker kill "$replica_a" >/dev/null
evaluate_loop kill "$trigger" "$id_a2"
docker start "$replica_a" >/dev/null
await_ready "$replica_a"
await_through_ingress "$(instance_of "$replica_a")"

step "27 a replica without its database is withdrawn and rejoins"
start_loop unready 30
trigger=$(now_ms)
docker network disconnect "$db_network" "$replica_b"
[[ "$(request_in "$replica_b" /_health)" == 200$'\t'* ]] || { echo "entryway-smoke: the unready replica is not alive" >&2; exit 1; }
[[ "$(request_in "$replica_b" /_readyz)" == 503$'\t'* ]] || { echo "entryway-smoke: the replica without its database reports ready" >&2; exit 1; }
await_loop_past $((trigger + 12000))
reconnect=$(now_ms)
docker network connect "$db_network" "$replica_b"
evaluate_loop unready "$trigger" "$id_b" "$reconnect"

step "28 with no replica ready the ingress refuses with a retry hint"
start_loop none-ready 30
trigger=$(now_ms)
docker stop "$postgres" >/dev/null
for replica in "$replica_a" "$replica_b"; do
  [[ "$(request_in "$replica" /_health)" == 200$'\t'* ]] || { echo "entryway-smoke: $replica is not alive without its database" >&2; exit 1; }
done
await_loop_past $((trigger + 14000))
restart=$(now_ms)
docker start "$postgres" >/dev/null
evaluate_loop none-ready "$trigger" "" "$restart"

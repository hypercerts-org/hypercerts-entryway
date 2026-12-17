#!/usr/bin/env bash
# Fast local PostgreSQL database contract runner without AiaB.
# Starts an ephemeral tmpfs Postgres container over a private Unix socket
# (no Docker host ports published) with a loopback TCP bridge so TCP-level
# fault-injection tests (lifecycle.test.mjs) work identically to CI.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
source "$root/tests/support/rootless-docker.sh"

if [[ ${DATABASE_DOMAIN+x} && -n "$DATABASE_DOMAIN" ]]; then
  node "$root/tests/support/database-domains.mjs" --validate "$DATABASE_DOMAIN"
fi

container="hypercerts-entryway-pg-local-$$"
sockdir=$(mktemp -d "${TMPDIR:-/tmp}/entryway-pg-sock-XXXXXX")
portfile=$(mktemp "${TMPDIR:-/tmp}/entryway-pg-port-XXXXXX")
chmod 777 "$sockdir"
bridge_pid=''

cleanup() {
  if [[ -n "$bridge_pid" ]]; then
    kill "$bridge_pid" 2>/dev/null || true
    wait "$bridge_pid" 2>/dev/null || true
  fi
  rm -f "$portfile"
  # Graceful stop makes postgres unlink its own socket/lock files before exit.
  docker --context "$DOCKER_CONTEXT" stop --time 5 "$container" >/dev/null 2>&1 || true
  docker --context "$DOCKER_CONTEXT" rm --force --volumes "$container" >/dev/null 2>&1 || true
  rm -rf "$sockdir" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker --context "$DOCKER_CONTEXT" run --detach --name "$container" \
  --volume "$sockdir:/var/run/postgresql" \
  --tmpfs /var/lib/postgresql/data:rw \
  --env POSTGRES_DB=account_authority \
  --env POSTGRES_USER=authority_owner \
  --env POSTGRES_HOST_AUTH_METHOD=trust \
  postgres:16.15-alpine3.24 \
  -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=300 -c listen_addresses= >/dev/null

# Wait until the Unix socket accepts queries, then bridge loopback TCP -> socket.
cd "$root"
node --input-type=module - "$sockdir" <<'JS'
import pg from "pg";
const sockdir = process.argv[2];
const url = `postgresql://authority_owner@localhost/account_authority?host=${encodeURIComponent(sockdir)}`;
const deadline = Date.now() + 30_000;
for (;;) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1000 });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("SELECT 1");
    await client.end();
    break;
  } catch {
    await client.end().catch(() => {});
    if (Date.now() >= deadline) {
      console.error("Local PostgreSQL did not accept socket connections in time");
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}
JS

node --input-type=module - "$sockdir/.s.PGSQL.5432" "$portfile" <<'JS' &
import { createServer, connect } from "node:net";
import { writeFileSync } from "node:fs";
const [socketPath, portFile] = process.argv.slice(2);
// Without noDelay a reply split over several writes waits for the client's
// delayed ACK (about 40 ms on Linux); pg itself disables Nagle on its socket.
const server = createServer({ noDelay: true }, (client) => {
  const upstream = connect(socketPath);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.pipe(upstream);
  upstream.pipe(client);
});
server.listen(0, "127.0.0.1", () => {
  writeFileSync(portFile, String(server.address().port));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
JS
bridge_pid=$!

for _ in $(seq 1 50); do
  [[ -s "$portfile" ]] && break
  sleep 0.1
done
port=$(cat "$portfile")
[[ "$port" =~ ^[0-9]+$ ]] || { echo "Bridge did not publish loopback port" >&2; exit 1; }

report_dir="${DATABASE_REPORT_DIR:-$root/tests/artifacts/pg-local}"
mkdir -p "$report_dir"
env_args=(
  "CONTRACT_DATABASE_BACKEND=postgresql"
  "CONTRACT_DATABASE_URL=postgresql://authority_owner@127.0.0.1:$port/account_authority"
  "DATABASE_REPORT_DIR=$report_dir"
)
if [[ -n "${DATABASE_DOMAIN:-}" ]]; then
  env_args+=("DATABASE_DOMAIN=$DATABASE_DOMAIN")
fi
if [[ -n "${DATABASE_CONTRACT_CONCURRENCY:-}" ]]; then
  env_args+=("DATABASE_CONTRACT_CONCURRENCY=$DATABASE_CONTRACT_CONCURRENCY")
fi
env "${env_args[@]}" node "$root/tests/support/run-database-contracts.mjs"

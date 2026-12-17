#!/usr/bin/env bash
# Disposable PostgreSQL for the database contracts. Source it after
# rootless-docker.sh. run-pg-local.sh (`npm run test:pg`) and the
# `database-contracts` step of tests/local.sh both start it here, so that the
# image and the durability settings that make the suite fast cannot drift.
#
# The data directory is tmpfs and the server skips fsync: the contracts only
# need a correct database for the length of one run. Nothing the profile checks
# for backup or restore realism runs here; see `database-profile`.
local_postgres_image=postgres:16.15-alpine3.24

# local_postgres_start <container> <listen_addresses> [docker run option...]
# Starts the container detached. Extra options place it: a volume and an empty
# listen_addresses for a private Unix socket, or a network for TCP.
local_postgres_start() {
  local container=$1 listen_addresses=$2
  shift 2
  docker --context "$DOCKER_CONTEXT" run --detach --name "$container" "$@" \
    --tmpfs /var/lib/postgresql/data:rw \
    --env POSTGRES_DB=account_authority \
    --env POSTGRES_USER=authority_owner \
    --env POSTGRES_HOST_AUTH_METHOD=trust \
    "$local_postgres_image" \
    -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=300 -c "listen_addresses=$listen_addresses" >/dev/null
}

# local_postgres_stop <container>
# A graceful stop lets postgres unlink its own socket and lock files.
local_postgres_stop() {
  local container=$1
  docker --context "$DOCKER_CONTEXT" stop --time 5 "$container" >/dev/null 2>&1 || true
  docker --context "$DOCKER_CONTEXT" rm --force --volumes "$container" >/dev/null 2>&1 || true
}

# local_postgres_assert_removed <container>
# Fails if the container still exists, for callers that must not report a
# passing run while test data stays reachable.
local_postgres_assert_removed() {
  local container=$1
  if docker --context "$DOCKER_CONTEXT" container inspect "$container" >/dev/null 2>&1; then
    echo "PostgreSQL container $container was not removed" >&2
    return 1
  fi
}

# local_postgres_wait <container>
# Waits until the final server answers on TCP inside the container. The image
# first runs a temporary socket-only server to initialize the database, so a
# socket probe can succeed just before that server shuts down.
local_postgres_wait() {
  local container=$1 attempt
  for attempt in $(seq 1 150); do
    docker --context "$DOCKER_CONTEXT" exec "$container" pg_isready -h 127.0.0.1 -U authority_owner -d account_authority >/dev/null 2>&1 && return 0
    sleep 0.2
  done
  echo "PostgreSQL container $container did not become ready" >&2
  return 1
}

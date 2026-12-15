#!/usr/bin/env bash
# Future, local-only fixture preparation. Does not launch the browser test.
set -euo pipefail
# Receipts written by this shell (logs, archives index, fingerprint) keep the
# restrictive default; phases whose tree output becomes build contexts, image
# layers or mounted runtime content run under phase_readable's permissive
# umask, because container users such as the pinned compose's uid-10001
# services must be able to read those files.
umask 077
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
refuse() { echo "outgoing-moover preparation refused: $1" >&2; exit 2; }
variant=main
if [[ $# == 4 && "$3" == --variant && "$4" == control ]]; then variant=control; fi
[[ $# == 2 || "$variant" == control ]] || refuse 'expected PROJECT ENTRYWAY_SHA [--variant control]'
project=$1 revision=$2
[[ "$revision" =~ ^[a-f0-9]{40}$ ]] || refuse 'use the full reviewed Entryway SHA'
# The program is passed with -e, not on stdin: the gate's dependencies detect an
# entry-point run from argv[1], and "-" is not a path they can resolve. With -e
# the arguments start at argv[1].
read -r -d '' gate_check <<'JS' || true
import { pathToFileURL } from "node:url";
const [root, project] = process.argv.slice(1);
const gate = await import(pathToFileURL(`${root}/tests/support/outgoing-moover-gate.mjs`));
try {
  gate.assertLocalDepartureEnvironment();
  gate.assertDepartureProject(project);
  console.log(gate.forkRevision, gate.sandboxRevision, gate.departureRunnerLifetimeSeconds);
} catch {
  console.error("outgoing-moover preparation refused: not a local rootless departure project");
  process.exitCode = 2;
}
JS
setup=$(node --input-type=module -e "$gate_check" "$root" "$project")
read -r fork_pin aiab_pin runner_lifetime <<< "$setup"
[[ "$revision" == "$(git -C "$root" rev-parse HEAD)" && -z "$(git -C "$root" status --porcelain)" ]] || refuse 'Entryway checkout is not the reviewed clean snapshot'
[[ "$aiab_pin" == "$(cat "$root/tests/atmosphere/PIN")" ]] || refuse 'inconsistent AiaB pin'
sandbox="$root/tests/.runtime/$project"
work="$sandbox-preparation"
for path in "$sandbox" "$work" "$sandbox.departure-spent"; do
  [[ ! -e "$path" && ! -L "$path" ]] || refuse 'project path, preparation or guard already exists'
done
export DOCKER_CONTEXT=rootless ENTRYWAY_DOCKER_CONTEXT=rootless
export SANDBOX_CHECKOUT="$sandbox" SANDBOX_PROJECT="$project" ACCEPTANCE_REPORT_DIR="$work/artifacts"
unset COMPOSE_PROFILES COMPOSE_FILE COMPOSE_PROJECT_NAME BUILDX_BUILDER
unset ENTRYWAY_LATE_CUTOVER ENTRYWAY_PROFILE_NODE_COUNT DATABASE_BACKEND DATABASE_URL DEPLOYMENT_MODE TEST_IMAGES
# The inspector verifies the release binary the snapshot downloaded itself.
unset AIAB_BIN AIAB_CACHE_DIR
D() { docker --context rootless "$@"; }
[[ "$(D context inspect rootless --format '{{.Endpoints.docker.Host}}')" == "unix:///run/user/$(id -u)/docker.sock" ]] || refuse 'wrong Docker endpoint'
security=$(D info --format '{{json .SecurityOptions}}')
[[ "$security" == *name=rootless* ]] || refuse 'not a rootless Docker daemon'
label="label=com.docker.compose.project=$project"
for args in 'ps --all --quiet' 'network ls --quiet' 'volume ls --quiet' 'image ls --quiet'; do
  read -r -a parts <<< "$args"
  resources=$(D "${parts[@]}" --filter "$label")
  [[ -z "$resources" ]] || refuse 'existing project resources'
done
tags=$(D image ls --format '{{.Repository}}')
[[ -z "$(awk -v project="$project" '$0 == project || index($0, project "-") == 1' <<< "$tags")" ]] || refuse 'existing project image tags'
mkdir -p -- "$root/tests/.runtime"
# Atomic claim of this preparation directory; failures preserve it for review.
mkdir -- "$work"
printf 'project=%s source=%s fork=%s aiab=%s initial containers=0 networks=0 volumes=0 image-labels=0 image-tags=0\n' "$project" "$revision" "$fork_pin" "$aiab_pin" > "$work/empty.txt"
owner="$work/ownership.json"
python3 "$root/scripts/ci-ownership.py" init "$owner"
python3 "$root/scripts/ci-ownership.py" register "$owner" "$sandbox" "$project"
phase() {
  local name=$1; shift
  printf 'outgoing-moover preparation phase=%s\n' "$name"
  "$@" > "$work/$name.log" 2>&1 || refuse "phase $name failed; preserve private preparation directory"
}
# Tree-producing phases run under a permissive umask so cloned sources,
# extracted archives and built images stay readable by non-root container
# users. The log redirection stays in this restrictive shell, so every phase
# log remains private regardless of the inner umask.
phase_readable() {
  local name=$1; shift
  printf 'outgoing-moover preparation phase=%s\n' "$name"
  ( umask 022; "$@" ) > "$work/$name.log" 2>&1 || refuse "phase $name failed; preserve private preparation directory"
}
# The reviewed snapshot is the only Entryway source: its archive is the rig
# that local.sh runs from and the build context of every image built here.
git -C "$root" archive --format=tar "$revision" > "$work/entryway.tar"
mkdir "$work/entryway"
( umask 022; tar -xf "$work/entryway.tar" -C "$work/entryway" )
# Explicitly readable extraction: build contexts must not depend on umask.
chmod -R a+rX "$work/entryway"
sha256sum "$work/entryway.tar" >> "$work/archives.sha256"
rig="$work/entryway"
dockerfile=tests/support/pds-moover/Dockerfile
# The recipe that fetches and verifies the pinned fork commit; its digest is
# stamped on the image and compared by the inspector with the snapshot's bytes.
dockerfile_digest=$(git -C "$root" show "$revision:$dockerfile" | sha256sum); dockerfile_digest=${dockerfile_digest%% *}
[[ "$dockerfile_digest" =~ ^[a-f0-9]{64}$ && "$dockerfile_digest" == "$(sha256sum < "$rig/$dockerfile" | cut -d' ' -f1)" ]] || refuse 'fork Dockerfile differs from the reviewed snapshot'
phase builder D buildx inspect rootless
grep -Eq '^Driver:[[:space:]]+docker[[:space:]]*$' "$work/builder.log" || refuse 'unexpected Buildx driver'
grep -Eq '^Endpoint:[[:space:]]+rootless[[:space:]]*$' "$work/builder.log" || refuse 'unexpected Buildx endpoint'
# prepare initializes the sandbox with the pinned aiab release, downloaded and
# checksum-verified into the snapshot's empty cache (tests/atmosphere/prepare.sh,
# aiab-bin.sh), and runs the drift checks; up builds the images, checks access
# and enrolls every host in the registry (tests/local.sh).
phase_readable prepare bash "$rig/tests/local.sh" prepare
# The generated sandbox becomes the compose build context and mounted runtime
# source. Making it explicitly readable keeps image contents independent of the
# creator's umask; a+rX never adds an execute bit, so the inspector's
# file-mode comparison with a fresh `aiab init` still holds.
chmod -R a+rX "$sandbox"
phase_readable up bash "$rig/tests/local.sh" up
fork_tag="$project-fork-ui:local"
phase_readable fork-build D buildx build --builder rootless --load \
  --build-arg "MOOVER_COMMIT=$fork_pin" \
  --label "org.opencontainers.image.revision=$fork_pin" \
  --label "local.entryway.dockerfile-sha256=$dockerfile_digest" \
  --tag "$fork_tag" --file "$rig/$dockerfile" "$rig"
fork_image=$(D image inspect --format '{{.Id}}' "$fork_tag")
[[ "$fork_image" =~ ^sha256:[a-f0-9]{64}$ ]] || refuse 'fork image ID not recorded'
printf '%s\n' "$fork_image" > "$work/fork-image-id.txt"
cd -- "$sandbox"
base=(docker --context rootless compose --project-name "$project" -f "$sandbox/compose.yaml" -f "$rig/tests/atmosphere/stacks/incoming-source-mail.yaml")
fixture=("${base[@]}" -f "$rig/tests/support/outgoing-moover.compose.yaml")
# The no-fallback control layers one more overlay: the fork's two resolution
# settings point at a wrong in-sandbox origin. Nothing else differs.
[[ "$variant" != control ]] || fixture+=(-f "$rig/tests/support/outgoing-moover-control.compose.yaml")
fixture+=(--profile moover)
phase base-config "${base[@]}" --profile moover config --format json
phase overlay-config "${fixture[@]}" config --format json
phase selected-images D image inspect --format '{{.Id}}' "$project:local" "$project-browser:local" "$fork_tag"
phase_readable fixture-up "${fixture[@]}" up -d --wait --no-deps --no-build --pull never --force-recreate entryway pds-moover
phase idle-runner "${base[@]}" run --detach --rm --no-deps --name "$project-browser" browser sleep "$runner_lifetime"
inspect_args=(--inspect "$sandbox" "$project")
[[ "$variant" != control ]] || inspect_args+=(--variant control)
node "$root/tests/support/run-outgoing-moover.mjs" "${inspect_args[@]}" > "$work/fingerprint.json" || refuse 'inspection failed; keep the owned runtime for review'
# Re-tighten the private preparation directory: permissive phases may have
# created receipt files (for example artifacts/docker-context.json) that
# must stay 0600/0700 like the rest of this directory.
chmod 700 -- "$work"
chmod -R go-rwx -- "$work"
printf 'outgoing-moover preparation complete; review %s/fingerprint.json; no dispatch\n' "$work"

#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)
sandbox=${SANDBOX_CHECKOUT:-"$root/tests/.runtime/atmosphereinabox"}
source "$here/aiab-bin.sh"
aiab=$(resolve_aiab_bin "$root")
mkdir -p "$sandbox"
"$aiab" init "$sandbox"
# Layer 2 drift check: an AiaB bump without a release-record bump stops here.
if ! node "$here/pds-release.mjs" record-vs-pin "$here/pds-release.json" "$sandbox/compose/pds.yaml"; then
  # init keeps templates it finds, so a workspace seeded by an older AiaB keeps its old pds.yaml.
  echo "The sandbox at $sandbox may predate the pinned AiaB; if it is disposable, move it aside and rerun." >&2
  exit 1
fi
python3 "$here/install.py" "$root" "$sandbox"

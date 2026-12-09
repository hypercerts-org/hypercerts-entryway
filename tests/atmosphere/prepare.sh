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
node "$here/pds-release.mjs" record-vs-pin "$here/pds-release.json" "$sandbox/compose/pds.yaml"
python3 "$here/install.py" "$root" "$sandbox"

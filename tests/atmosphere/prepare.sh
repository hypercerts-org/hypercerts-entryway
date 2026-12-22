#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)
sandbox=${SANDBOX_CHECKOUT:-"$root/tests/.runtime/atmosphereinabox"}
source "$here/aiab-bin.sh"
aiab=$(resolve_aiab_bin "$root")
mkdir -p "$sandbox"
"$aiab" init "$sandbox"
python3 "$here/install.py" "$root" "$sandbox"

#!/usr/bin/env bash
# Resolve the pinned Atmosphere in a Box (aiab) Go CLI binary with SHA-256 verification.
# Honors AIAB_BIN when explicitly supplied (for tests or pre-installed binaries);
# otherwise downloads and caches the pinned release archive under tests/.runtime/bin/.
set -euo pipefail

resolve_aiab_bin() {
  local root=$1
  if [[ -n "${AIAB_BIN:-}" ]]; then
    [[ -x "$AIAB_BIN" ]] || { echo "AIAB_BIN is not executable: $AIAB_BIN" >&2; return 1; }
    printf '%s\n' "$AIAB_BIN"
    return 0
  fi

  local release="$root/tests/atmosphere/aiab-release.json"
  local os arch platform meta version repo asset expected
  os=$(uname -s | tr '[:upper:]' '[:lower:]')
  arch=$(uname -m)
  case "$arch" in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) echo "Unsupported architecture for aiab: $arch" >&2; return 1 ;;
  esac
  platform="${os}_${arch}"

  meta=$(node -e '
const fs = require("node:fs");
const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const item = r.checksums?.[process.argv[2]];
if (!item) { console.error("Unsupported platform for aiab:", process.argv[2]); process.exit(1); }
console.log([r.version, r.repository, item.asset, item.sha256].join("\t"));
' "$release" "$platform") || return 1
  IFS=$'\t' read -r version repo asset expected <<< "$meta"

  local cache_dir="${AIAB_CACHE_DIR:-$root/tests/.runtime/bin}"
  local target="$cache_dir/aiab-${version}-${platform}"
  if [[ -x "$target" ]]; then
    printf '%s\n' "$target"
    return 0
  fi

  mkdir -p "$cache_dir"
  local lock="$cache_dir/.aiab-${version}-${platform}.lock"
  (
    flock 9
    if [[ -x "$target" ]]; then
      exit 0
    fi
    local work archive actual url
    work=$(mktemp -d "$cache_dir/.aiab-download.XXXXXX") || exit 1
    trap 'rm -rf "$work"' EXIT
    archive="$work/$asset"
    url="${repo}/releases/download/${version}/${asset}"
    curl -fsSL "$url" -o "$archive" || exit 1
    actual=$(sha256sum "$archive" | awk '{print $1}') || exit 1
    if [[ "$actual" != "$expected" ]]; then
      echo "AiaB archive checksum mismatch for $asset: got $actual, expected $expected" >&2
      exit 1
    fi
    tar -xzf "$archive" -C "$work" aiab || exit 1
    chmod 0755 "$work/aiab" || exit 1
    mv -f "$work/aiab" "$target" || exit 1
  ) 9>"$lock" || return 1

  printf '%s\n' "$target"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
  resolve_aiab_bin "$(cd "$here/../.." && pwd)"
fi

#!/bin/sh
# Turn document-shaped variables into 0600 files for the application, which
# reads protected files instead of long JSON or PEM values. A content variable
# and its *_FILE variable must not both be set.
set -eu
umask 077
directory=/run/entryway
for name in PDS_REGISTRY_KEYRING PDS_REGISTRY_TARGETS PDS_REGISTRY_CA PDS_HEALTH_CONTACTS; do
  file="${name}_FILE"
  eval "content=\${$name:-}"
  eval "path=\${$file:-}"
  if [ -n "$content" ] && [ -n "$path" ]; then
    echo "$name and $file are both set" >&2
    exit 1
  fi
  if [ -n "$content" ]; then
    printf '%s' "$content" > "$directory/$name"
    eval "export $file=$directory/$name"
    unset "$name"
  fi
done
# PDS_ROTATION_KEYS holds one "<hostId>.<keyRef>=<64 hex characters>" per line.
# Each line becomes <hostId>.<keyRef>.key in a 0600 key directory that the
# application reads through PDS_ROTATION_KEY_DIR. The operator removes the
# variable after the key is stored; it never reaches the application.
if [ -n "${PDS_ROTATION_KEYS:-}" ]; then
  if [ -n "${PDS_ROTATION_KEY_DIR:-}" ]; then
    echo "PDS_ROTATION_KEYS and PDS_ROTATION_KEY_DIR are both set" >&2
    exit 1
  fi
  keys="$directory/rotation-keys"
  mkdir -p "$keys"
  while IFS== read -r name value; do
    [ -n "$name" ] || continue
    case "$name" in
      .* | *[!A-Za-z0-9._-]*)
        echo "PDS_ROTATION_KEYS has an invalid host or reference name" >&2
        exit 1
        ;;
    esac
    printf '%s' "$value" > "$keys/$name.key"
  done <<KEYS
$PDS_ROTATION_KEYS
KEYS
  export PDS_ROTATION_KEY_DIR="$keys"
  unset PDS_ROTATION_KEYS
fi
exec "$@"

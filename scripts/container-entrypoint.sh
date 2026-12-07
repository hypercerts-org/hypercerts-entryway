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
exec "$@"

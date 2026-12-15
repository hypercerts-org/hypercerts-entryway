#!/bin/sh
# Only balancing policies without client affinity are supported.
set -eu
case "${ENTRYWAY_LB_POLICY:-least_conn}" in
  least_conn | round_robin) ;;
  *)
    echo "ENTRYWAY_LB_POLICY must be least_conn or round_robin" >&2
    exit 1
    ;;
esac
exec "$@"

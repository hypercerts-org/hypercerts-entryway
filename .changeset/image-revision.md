---
"hypercerts-entryway": patch
---

Images built with `--build-arg ENTRYWAY_REVISION=<40-hex commit>` now report that commit as `fingerprint.application.revision` in `/_ready` and in the `entryway.started` log line. When both are valid, the baked value wins over `RAILWAY_GIT_COMMIT_SHA`; without it, Railway git deployments still report `RAILWAY_GIT_COMMIT_SHA`. Do not set `ENTRYWAY_REVISION` as a service variable: it would make a node report a commit it was not built from.

The field is informational. Nodes can be upgraded one at a time, and nodes with and without a baked revision can serve together; their `fingerprint.digest` differs until both run the same image.

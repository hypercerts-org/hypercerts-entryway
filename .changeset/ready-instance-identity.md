---
"hypercerts-entryway": minor
---

`GET /_ready` now reports which process answered in a new `instance` object: `instanceId` (the per-boot ID, equal to the `x-entryway-instance` response header), `deploymentMode` (`single-node` or `multi-node`), `hostname`, and `platform`, which holds `replicaId` and `deploymentId` copied from `RAILWAY_REPLICA_ID` and `RAILWAY_DEPLOYMENT_ID`. `platform` and each of its keys appear only when the variable is set to a non-empty string; no other environment value is reported.

`/_ready` now also exists before activation, in the `registry-bootstrap` phase, where its body is only `{"instance":{…}}`. In both phases it requires `ADMIN_PASSWORD` as Basic credentials for the user `admin` and answers a bare 401 otherwise; it answers 429 after 60 rejected credentials from one client address within 15 minutes, per process, and requests with valid credentials are not counted. After activation the existing `status`, `schema`, `pending`, and `custody` fields are unchanged.

The `entryway.started` log line gains `deploymentMode`, `databaseBackend`, `hostname`, and the optional `platform`; `entryway.stopped` gains `hostname` and the optional `platform`. `/_readyz` is unchanged.

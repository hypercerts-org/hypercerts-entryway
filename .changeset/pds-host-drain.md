---
"hypercerts-entryway": minor
---

A global administrator can start a host drain with `node scripts/pds-registry.mjs drain-start --host <hostId> --request-file <path>` (`POST /admin/pds-registry/hosts/:hostId/drain`). The request file holds exactly `revision` (the host's active revision), `expectedLifecycleVersion`, `targetHostId` (the one host its accounts move to, which must be able to take accounts now) and `commandKey` (a retry key). The command sets the host `draining`, which stops new placements on it, and creates a drain run with one item per account on the host. Sending the same request again returns the same run. `PdsDrainConflict` (HTTP 409) answers a `commandKey` reused with a different request, a destination that is the host itself, and a second run while one is active; that last case only when the request names the host's current revision and lifecycle version, because the first start moves the lifecycle version on. A stale revision or lifecycle version, a destination that cannot take accounts, or an unknown host is refused with `OperationConflict` (HTTP 409). `lifecycle drain` is unchanged: it stops new placements and starts no run.

After `drain-start`, Entryway moves the host's active accounts to the named destination one at a time, with no user action and no further command. An account that is not active, such as a deactivated one, is not moved and shows `DrainAccountIneligible`. A move starts only while the source host is healthy and the destination can take accounts; until both are true the remaining accounts wait and nothing is sent to either PDS.

`node scripts/pds-registry.mjs drain-status --host <hostId>` (`GET /admin/pds-registry/hosts/:hostId/drain`) shows the host's latest run: its state, destination and version; how many accounts are waiting to be started (`pending`), started and not finished (`admitted`), moved (`complete`), `cancelled` and `abandoned`; up to 50 accounts that carry an error, with their DID and code; and for an active run `gate`: `sourceReadable` and `destinationEligible`, whether moves can start right now. A host with no run answers `drain: null`.

`show` gains `retirement`, what stands in the way of retiring the host (counts and sample DIDs), and `drain`, the same status as `drain-status`.

The schema gained two tables for drain runs and their items. Disposable databases are recreated.

Cancelling a run and retiring the host arrive in later changes of this release.

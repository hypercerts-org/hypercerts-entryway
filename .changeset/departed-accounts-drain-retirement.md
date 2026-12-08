---
"hypercerts-entryway": minor
---

A host drain no longer selects an account that departed publicly. `drain-start` and its top-up make no item for a row with status `departed`, and such an account's item closes as a deleted or moved account's does. A drain never moves the account.

A departed account is counted as a retained copy of its source host. `retirement-status` and `show` count it under `retention.retainedSources`, with its DID in the samples, and never under `placements`. Retiring that host answers `PdsRetirementBlocked` until the operator releases its retention. Nothing sets an account to `departed` yet, so no operator action is needed.

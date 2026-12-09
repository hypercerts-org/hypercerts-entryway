---
"hypercerts-entryway": minor
---

A host drain no longer selects an account whose public departure has been settled. `drain-start` and its top-up make no item for a row with status `departed`, and such an account's item closes as a deleted or moved account's does. A drain never moves a `departed` account.

A departed account and any `account_departures` receipt naming its source host count as one retained copy of that host under `retention.retainedSources` in `retirement-status` and `show`, with its DID in `samples.retainedSources` and never under `placements`. Retiring that host answers `PdsRetirementBlocked` until the operator releases its retention.

Limits: nothing sets an account to `departed` yet, so no operator action is needed. Non-qualifying (held) departures are not yet persisted as held: they leave the account row in its existing status (such as `active`) and are not yet excluded from host drains.

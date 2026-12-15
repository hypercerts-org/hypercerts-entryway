---
"hypercerts-entryway": patch
---

The reconciliation worker no longer turns an in-flight cooperative departure into a permanent hold.

Between a migration tool's PLC submission and its source deactivation, the PLC update already points away while the source PDS is still active. A reconciliation pass in that window previously recorded a `source-pds-not-deactivated` hold, which never resolves, so the account stayed `active` with its old credentials usable. Reconciliation (including `POST /admin/reconcile`) now reports `{ "status": "deferred", "reason": "source-pds-not-deactivated" }` for that account and settles the departure on a later pass once the source is deactivated. Other partial moves are still held. If a tool never deactivates the source, reconciliation keeps checking the account on every pass; record a hold with `POST /admin/reconcile` and a body of `{ "did": "<did>" }` to stop it.

See [Departure settlement and hold behavior](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented).

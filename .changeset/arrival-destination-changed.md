---
"hypercerts-entryway": patch
---

Claiming a prepared incoming arrival whose destination host changed revision, public URL or `stagedIncomingMigration` mode since preparation now fails with `ArrivalDestinationChanged` (HTTP 409), telling the user to prepare the arrival again. A host that is only temporarily unavailable on the saved revision still returns `PdsLifecycleIneligible` with the "try again later" message.

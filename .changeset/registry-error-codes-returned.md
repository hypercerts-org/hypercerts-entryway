---
"hypercerts-entryway": patch
---

The registry, arrival and account error codes `PdsModeChangeBlocked`, `PdsSuccessorIdentityChanged`, `PdsRegistryKeyringMismatch`, `PdsLifecycleIneligible`, `ArrivalDestinationChanged`, `AccountSelectionRequired` and `RequiredSignerUnavailable` are now returned in the response body (and logged) as documented. The shared error handler previously replaced them with `RequestFailed`.

---
"hypercerts-entryway": patch
---

The registry and arrival error codes `PdsModeChangeBlocked`, `PdsSuccessorIdentityChanged`, `PdsRegistryKeyringMismatch`, `PdsLifecycleIneligible` and `ArrivalDestinationChanged` are now returned in the response body (and logged) as documented. The shared error handler previously replaced them with `RequestFailed`.

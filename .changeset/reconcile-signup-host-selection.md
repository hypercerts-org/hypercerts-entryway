---
"hypercerts-entryway": patch
---

Reconciliation now completes an interrupted signup that recorded how its data
server was chosen (XRPC `createAccount` and `random` handle mode). Such a signup
stayed `OperationPending`. No operator action is needed beyond the usual
reconcile run.

---
"hypercerts-entryway": patch
---

A migration tool can now deactivate the old account on a managed PDS after moving the DID away from Entryway.

After the PLC move, the managed PDS forwards the tool's `com.atproto.server.deactivateAccount` to Entryway with a service token signed by the account's former repository key. Entryway checked that token against the moved DID document, which names the destination's key, and refused it with `401 InvalidToken`, so the source stayed active and the departure never settled. Entryway now accepts the former key for this one method, only while the DID names a PDS outside every managed host and only with the key of the PLC operation on the account's managed host that the move followed. Such a request cannot set `deleteAfter`, so it never schedules erasure of the retained copy. Other methods, and accounts that have already departed, are unchanged. If the source host is retired, dissociated or has no PLC endpoint, or the PLC directory is unreachable, the tool still gets `401 InvalidToken` and the departure needs operator reconciliation.

See [Departure settlement and hold behavior](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented).

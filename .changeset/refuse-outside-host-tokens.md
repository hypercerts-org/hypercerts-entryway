---
"hypercerts-entryway": patch
---

While an account's DID document names a PDS outside the fleet, Entryway no longer accepts that PDS's service tokens for account methods. It used to accept service tokens signed with the new PDS's key until it had recorded the departure, or for as long as the departure was held. Account methods now answer them with `401 InvalidToken` as soon as the DID document names a PDS that is not an associated host, or no PDS at all. `deactivateAccount` still works, so migration tools can finish a move, but it can no longer set `deleteAfter`. Once the departure is recorded, every method answers `401 AccountNotFound`.

Password sessions, OAuth tokens and moves between your own PDSes are unchanged. If you imported an account whose DID document names another address than its PDS's registered public URL, calls that PDS forwards for it are now refused, except deactivation without `deleteAfter`, until the document is corrected; the key-rotation card lists these accounts as `points-elsewhere`. See [Service tokens after a move](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md).

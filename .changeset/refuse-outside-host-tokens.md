---
"hypercerts-entryway": minor
---

While an account's DID document names a PDS outside the fleet, Entryway no longer accepts that PDS's service tokens for account methods. It used to accept service tokens signed with the new PDS's key until it had recorded the departure, or for as long as the departure was held. Account methods now answer them with `401 InvalidToken` as soon as the DID document names a PDS that is not an associated host, or no PDS at all. `deactivateAccount` still works, so migration tools can finish a move. Once the departure is recorded, every method answers `401 AccountNotFound`.

A PDS can no longer schedule deletion. A `deactivateAccount` that a PDS forwards with `deleteAfter` is refused with `400 InvalidRequest` before anything changes, whichever PDS signed it. Applications that schedule deletion through a PDS now get this error; the account's main-password session and an OAuth token can still schedule it, each used at Entryway's own address, and deactivation without `deleteAfter` is unchanged.

An unconfirmed email, as on accounts imported with an unconfirmed address, can no longer be changed through a PDS: `requestEmailUpdate` and `updateEmail` forwarded by a PDS answer `400 InvalidRequest`, with or without a code. Confirm the current address first, or send the change to Entryway's own address with a main-password session. Confirming the address on file with a mailed code through a PDS still works. The console does not serve an imported account that is not bound.

Password sessions, OAuth tokens and moves between your own PDSes are unchanged. If you imported an account whose DID document names another address than its PDS's registered public URL, calls that PDS forwards for it are now refused, except deactivation without `deleteAfter`, until the document is corrected; the key-rotation card lists these accounts as `points-elsewhere`. See [Service tokens after a move](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md).

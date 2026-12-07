---
"hypercerts-entryway": minor
---

Once the registry is serving, associating or retiring a host is no longer refused because of ordinary sign-in, OAuth, password-session, security, invite or queued mail records. Browser sign-in flows, OAuth requests, tokens and grants, password sessions, security challenges, versions and limits, email-change and invite records, rate limits and queued mail of any purpose no longer count as references. A host that an account is placed on is still refused: association refuses it as referenced, and retirement answers `PdsRetirementBlocked`.

Associating or retiring a host is also no longer refused because accounts changed a password or email, or were deactivated, reactivated or deleted on another host. A completed account action that wrote nothing about a host no longer counts as a reference, and a completed status change or account deletion counts as history on the host that served the account. A host that such an operation dealt with is still refused association as referenced, but its retirement is not refused for it.

Associating or retiring a host is also no longer refused because an account changed its handle or an operator refreshed the custody evidence of an account. A completed handle change counts as history on the host that served the account, and a custody refresh names no host. A host that a handle change dealt with is still refused association as referenced, but its retirement is not refused for it.

Associating or retiring a host no longer reads the copies that a managed move keeps of a moved account's repository and files, nor sign-in and session state, so its cost no longer grows with the data of moved accounts. The hosts it refuses do not change.

Associating or retiring a host is also no longer refused because an account was moved from one host to another, by its owner or by a host drain. The destination counts as the account's host, and the source is refused because it keeps the account's inactive copy.

Associating or retiring a host is also no longer refused because a managed move was refused by its destination when it was admitted, or because a move was abandoned before it had started, as a cancelled host drain does with the moves that have not begun. Such a move counts as history on the source and on the destination it named: it reserved, signed and wrote nothing on either, and the account stayed where it was. A host that such a move dealt with is still refused association as referenced, but its retirement is not refused for it.

Associating or retiring a host is also no longer refused because an account returned to a host it had left, or because the destination of a move published it and then failed to create the account, so that the move created it with a second key after an operator's recovery. Such a move counts like any other move: the host the account is on is refused because the account is there, and the host it left is refused because it keeps the account's inactive copy. The key the repaired move reserved first is an unused reserved key of its destination: `show` counts it under `retention.reservedKeys`, and retiring the destination answers `PdsRetirementBlocked` while it is held.

Associating or retiring any host is still refused while a move is unfinished. It also stays refused while an arrival claim or an external import is recorded, while a standalone signing-key reservation is unfinished or bound to an account's DID, and by any record the proof does not recognize. A completed standalone signing-key reservation counts as a retained obligation of its host until the operator releases it, and associating a host at that address stays refused. There is no schema change and no operator action is needed.

Associating or retiring any host is no longer refused, as unmapped, because a signup was refused by a host that could not take accounts: such a signup is settled at its refusal and leaves no pending operation. A signup the host refused after a reservation counts as history on that host. The state of the synthetic test client that only the sandbox mounts (`client:` rows) is not read as a reference either.

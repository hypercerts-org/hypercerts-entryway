---
"hypercerts-entryway": minor
---

Once the registry is serving, associating or retiring a host is no longer refused because of ordinary sign-in, OAuth, password-session, security, invite or queued mail records. Browser sign-in flows, OAuth requests, tokens and grants, password sessions, security challenges, versions and limits, email-change and invite records, rate limits and queued mail of any purpose no longer count as references. A host that an account is placed on is still refused as referenced.

Associating or retiring a host is also no longer refused because accounts changed a password or email, or were deactivated, reactivated or deleted on another host. A completed account action that wrote nothing about a host no longer counts as a reference, and a completed status change or account deletion counts as history on the host that served the account. A host that such an operation dealt with is still refused as referenced.

Associating or retiring a host is also no longer refused because an account changed its handle or an operator refreshed the custody evidence of an account. A completed handle change counts as history on the host that served the account, and a custody refresh names no host. A host that a handle change dealt with is still refused as referenced.

Associating or retiring a host no longer reads the copies that a managed move keeps of a moved account's repository and files, nor sign-in and session state, so its cost no longer grows with the data of moved accounts. The hosts it refuses do not change.

Associating or retiring a host is also no longer refused because an account was moved from one host to another, by its owner or by a host drain. The destination counts as the account's host, and the source is refused because it keeps the account's inactive copy.

Associating or retiring a host is also no longer refused because a managed move was refused by its destination when it was admitted, or because a move was abandoned before it had started, as a cancelled host drain does with the moves that have not begun. Such a move counts as history on the source and on the destination it named: it reserved, signed and wrote nothing on either, and the account stayed where it was. A host that such a move dealt with is still refused as referenced.

Associating or retiring any host is still refused while a move is unfinished, returned an account to a former host or was repaired, until a later change in this release. It also stays refused while a standalone signing-key reservation, an arrival claim or an external import is recorded, and by any record the proof does not recognize. There is no schema change and no operator action is needed.

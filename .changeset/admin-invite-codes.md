---
"hypercerts-entryway": minor
---

Administrators can create, list and disable invite codes on the new **Invites** page (`/admin/invites`), or with `createInviteCodes`, `listInviteCodes` and `disableInviteCodes` under `org.hypercerts.entryway.admin.*`. Until now a code could only be created, one at a time, with `com.atproto.server.createInviteCode`. That method is unchanged.

A code can be bound to one PDS. A sign-up with a bound code is placed on that PDS, ahead of the default placement, and the code is refused for every other PDS. It does not make a PDS accept accounts: while the PDS is disabled, draining or unhealthy, the sign-up is refused. An account that arrives from another server keeps the destination it was prepared for, and a code bound to another PDS is refused.

**Until every node runs this release, create no bound code and no code for an account.** A node of the previous release ignores the binding and accepts the code for any PDS. It also shows an account every stored field of the account's codes, including the DID of the administrator who created them. The upgrade itself needs no coordinated stop, there is no schema change, and existing codes stay valid for any PDS.

An email address is no longer locked out by the code of a failed sign-up. If that code was disabled or is bound to another PDS, a different valid code replaces it, and so does no code when none is required. The held code gets its use back.

`com.atproto.server.getAccountInviteCodes` now returns only the fields of the stock definition.

See [Invite codes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#invite-codes).

---
"hypercerts-entryway": minor
---

Administrators can create, list and disable invite codes on the new **Invites** page (`/admin/invites`), or with `createInviteCodes`, `listInviteCodes` and `disableInviteCodes` under `org.hypercerts.entryway.admin.*`. Until now a code could only be created, one at a time, with `com.atproto.server.createInviteCode`. With `ADMIN_PASSWORD` that method works as before, with three exceptions. It refuses an account whose invites an administrator has disabled. It takes only a DID or `admin` in `forAccount`: with a handle, earlier releases made a code that the account's own list did not show. And it refuses a `hostId`, which it does not act on.

A code can be bound to one PDS. A sign-up with a bound code is placed on that PDS, ahead of the default placement, and the code is refused for every other PDS. It does not make a PDS accept accounts: while the PDS is disabled, draining or unhealthy, the sign-up is refused. An account that arrives from another server keeps the destination it was prepared for, and a code bound to another PDS is refused.

**The first bound code, and the first code for an account, need a coordinated cutover: create neither until every node runs this release.** A node of the previous release ignores the binding and accepts the code for any PDS. It also shows an account every stored field of the account's codes, including the DID of the administrator who created them. Both apply again if you go back to that release. There is no schema change, existing codes stay valid for any PDS, and as long as no such code was created, nodes can be upgraded one at a time. See [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

A PDS operator or a delegated admin key can bring a PDS to at most 10,000 bound codes that nobody has used, disabled ones included. Above that, creating codes answers `409 OperationConflict`. Fleet administrators and `ADMIN_PASSWORD` are not limited.

An email address is no longer locked out by the code of a failed sign-up. If that code was disabled or is bound to another PDS, a different valid code replaces it, and so does no code when none is required. The held code gets its use back.

`com.atproto.server.getAccountInviteCodes` now returns only the fields of the stock definition.

See [Invite codes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#invite-codes).

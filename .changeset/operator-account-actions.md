---
"hypercerts-entryway": minor
---

PDS operators can now manage the accounts on their PDSes, also where another note says that an operator can only read. On an account's page, or with the matching methods under `org.hypercerts.entryway.admin.*`, an operator can take the account down, deactivate or reactivate it, end its sessions, change its email, send it mail, delete it and authorize the recovery of an uncertain request to one of their PDSes. An operator who holds both PDSes can also move an account between them. Setting a password works through `updateAccountPassword` only; the console has no form for it. On the **Invites** page, or with the three invite methods, an operator creates, lists and disables codes for their PDSes.

**Every member of an operator group that has a PDS gets these rights with the upgrade.** Check the members and the PDSes of your groups on **Operator Groups** first. As at any PDS, someone who can set an account's email or password can sign in as that account. Each change stores an audit record with the operator's DID and the role `pds-operator`.

**An operator cannot take over or delete an account that has a role in the console.** Setting the email or the password of a fleet administrator or a PDS operator, and deleting the account, answers `403` to an operator, also for the operator's own account. A member of an operator group counts as well, also while the group has no PDS. A fleet administrator can still do it. An operator can still take such an account down or deactivate it; a fleet administrator can reverse that. Keep one administrator whose account is on no PDS of an operator, or `ADMIN_PASSWORD`.

**Check an account before you give it a role in the console.** An operator can have set its email or password while it had no role, and may still be able to sign in as it. Before you add an administrator or a group member, look for `admin-password-set` and `admin-email-change` records of that DID, and look again afterwards. An imported account has no such record, although whoever ran its PDS can have chosen its email and password. See [Roles](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#roles).

- An operator's change ends the sessions, grants and remembered devices of that account. It does not end the person's browser sign-in at Entryway, which can cover accounts on PDSes the operator does not hold. The same change by a fleet administrator still ends it.
- An operator can reverse a takedown that a fleet administrator applied. While an unfinished move takes an account to a PDS the operator does not hold, the operator can neither take it down nor reverse a takedown.
- The operator's PDSes and the account's PDS are read again when the change is made. A PDS that was just revoked, or an account that just moved, stops it with `403`.
- An account on another PDS and one that does not exist get the same `403`.

**Deactivating an account through an app no longer signs the user out of Entryway in the browser.** `com.atproto.server.deactivateAccount` ended the browser sign-in for every account with the same email address, although an app acts for one account only. It still ends all sessions, app access and remembered devices of the deactivated account, so opening that account at Entryway needs a new sign-in. To end the browser sign-in as well, use **Sign out all browsers** in account settings.

What needs a fleet administrator, and why, is in [Roles](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#roles).

The sign-up form again shows the invite code that a failed sign-up left behind as fixed when the code is valid for any PDS, because a different code is refused then. A code for one PDS can still be replaced.

Nodes can be upgraded one at a time. While a node of the previous release still serves, it refuses an operator's changes, and it can finish an operator's move and then also end the person's browser sign-in. Let operators move accounts once every node is upgraded.

---
"hypercerts-entryway": minor
---

Administrators can deactivate and reactivate an account, end all of its sessions, and find accounts by more than an exact address.

- **Deactivate or reactivate** on the account's page (`/admin/accounts/<did>`) or with `org.hypercerts.entryway.admin.setAccountStatus`. Deactivation ends every session and schedules no deletion. Reactivation cancels a deletion that the user scheduled; the page says so first. An account cannot be reactivated while it is taken down or has a departure hold.
- **Revoke all sessions** on the same page or with `org.hypercerts.entryway.admin.revokeAccountSessions`. The main password and the app passwords still work.
- **`com.atproto.admin.updateSubjectStatus`** at Entryway now accepts `deactivated`, alone or with `takedown`. Until now it refused a request that held it.
- **The account list** (`/admin/accounts` and `listAccounts`) filters by confirmed or unconfirmed email. The search also finds accounts by the start of an email address or a DID. A term without `@` or `did:` now matches email addresses as well as handles.

Each action stores an audit record, of type `admin-deactivate`, `admin-reactivate` or `admin-sessions-revoked`. See [Observe](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#observe) for the search rules and the records, and [Deactivating an account](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#deactivating-an-account) for a change that the PDS does not confirm and for access tokens already issued.

No action is needed, and nodes can be upgraded one at a time.

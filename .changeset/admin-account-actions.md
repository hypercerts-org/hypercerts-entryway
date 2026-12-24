---
"hypercerts-entryway": minor
---

Administrators can act on an account from its page in the admin console (`/admin/accounts/<did>`), and every such action records who made it.

- **Change the email.** The new address is unconfirmed; the password, app passwords, sessions and sign-in link are removed. The administrator types the account's handle to confirm.
- **Send mail** to the account's primary email.
- **Delete the account** with its repository and blobs. This cannot be undone. The administrator types the account's handle to confirm. Until now the console had no way to delete an account; every listed administrator now has one.
- **Authorize recovery** of an operation whose outcome at the PDS or the PLC directory is uncertain. The preconditions in [Supported operator recovery](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md#supported-operator-recovery) still apply.

Scripts can run the same actions, the takedown and a password change with six new procedures: `setAccountTakedown`, `updateAccountEmail`, `updateAccountPassword`, `sendAccountEmail`, `deleteAccount` and `authorizeAccountRecovery` under `org.hypercerts.entryway.admin.*`. The console has no form for a password.

Each action stores an audit record with the account, the administrator's DID and role, and the time. The DID is `null` when the shared `ADMIN_PASSWORD` was used, which includes the existing `com.atproto.admin.*` methods. A record never holds a password or the text of a mail. See [Observe](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#observe) for where the records are.

When an administrator's sign-in fails because their account's sign-in service cannot be reached or refuses, Entryway now logs an error code for it, without the handle or DID that was entered.

`POST /_operations/recovery` now names a refused authorization `InvalidOperationRecovery` instead of `RequestFailed`.

No action is needed, and nodes can be upgraded one at a time.

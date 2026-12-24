---
"hypercerts-entryway": minor
---

Administrators can create **admin keys** for one PDS, so a script or a stock admin tool no longer needs the shared `ADMIN_PASSWORD`. Fleet administrators can create them for every associated PDS, and PDS operators for their own, under **Admin keys** on the page of the PDS or with the new methods `createAdminKey`, `listAdminKeys` and `revokeAdminKey` under `org.hypercerts.entryway.admin.*`.

- **Use.** Point the tool at Entryway's URL, not the PDS's, with the user name `admin` and the key as the password. A key has the form `ewk1.<id>.<secret>`. Entryway shows it once and stores only a digest.
- **Methods.** Depending on its capabilities, a key can call, for the accounts on its PDS only:
  - `read`: `com.atproto.admin.getSubjectStatus`, `getAccountInfo`, `getAccountInfos` and `searchAccounts`, and fifteen reads of `com.atproto.sync` and `com.atproto.space`. **This includes the full contents of repositories, blobs and Spaces, also of accounts that are taken down or deactivated.**
  - `moderation`: `com.atproto.admin.updateSubjectStatus` and `getSubjectStatus`, for accounts, records and blobs.
  - `account-write`: `com.atproto.admin.updateAccountEmail`, `updateAccountPassword`, `updateAccountHandle`, `sendEmail` and `deleteAccount`, and `org.hypercerts.entryway.admin.revokeAccountSessions`.
  - `invite`: `com.atproto.server.createInviteCode` and `createInviteCodes`, and `com.atproto.admin.getInviteCodes`, `disableInviteCodes`, `disableAccountInvites` and `enableAccountInvites`.

  Any other account answers `403`. So does setting the email or the password of an account that has a role in the admin console, and deleting it, whoever made the key. A key opens no page and no other `org.hypercerts.entryway.*` method.
- **A key grows with later releases.** Every preset, not only `full`, also covers what later releases add below its commands. For a key without that, tick single methods in the form, or give the whole command of each method in `capabilities`, such as `/atproto/admin/account/write/send-email`.
- **Expiry.** Required, and at most 366 days ahead.
- **Revocation.** A key can be revoked at any time. It also ends for good when its operator group loses the PDS or is deleted, when the operator who made it leaves the group, when the fleet administrator who made it is removed, and when the PDS is retired.
- **What stays.** Invite codes, passwords and addresses that were set with a key stay when the key ends. The **Invites** page and `listInviteCodes` show the id of the key that created a code (`createdByKeyId`).
- **Limits.** A PDS can have 100 keys that are neither revoked nor expired. After 60 requests with a refused key from one client address within 15 minutes, a node answers `429` to every key from that address. Requests with a valid key do not count there, except those above the 600 below. All valid keys of one PDS together can make 600 requests a minute in one process, and have 20 requests at the same time that call the PDS; more get `429` with `Retry-After`. The password is not affected.

`ADMIN_PASSWORD` works as before. Audit records name the key in `keyId` with the role `delegated-key`, and each change with a key writes an `admin.action` log line. Each `getAccountInfo`, `getAccountInfos`, `searchAccounts`, `getSubjectStatus` and `getInviteCodes` with a key writes an `admin.read` line, which has the key and the PDS but nothing of what was asked for. If you alert on unknown log events, add it.

How to create, use and revoke keys is in [Delegated admin keys](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#delegated-admin-keys).

**This release is a coordinated cutover**, also where another note says that nodes can be upgraded one at a time. It adds the table `delegated_admin_keys`, and a node of the previous release refuses the migrated database. Back up the database and follow [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes). Existing data is unchanged.

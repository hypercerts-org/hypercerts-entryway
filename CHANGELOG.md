# hypercerts-entryway

## 0.5.1

### Patch Changes

- 8eecd11: Expand the built-in default `reservedHandles` list (applied when no custom list is saved in **Clients & Settings** or via `updateRuntimeSettings`) from `admin` and `auth` to 26 common infrastructure, mail, and service labels: `admin`, `api`, `app`, `auth`, `autoconfig`, `autodiscover`, `bounce`, `dns`, `entryway`, `ftp`, `imap`, `login`, `mail`, `mx1`, `mx2`, `ns1`, `ns2`, `oauth`, `pds`, `pop`, `send`, `smtp`, `status`, `support`, `www`, and `xrpc`.

  Deployments that already saved a custom `reservedHandles` list (including `[]`) keep their stored list unchanged. Existing accounts and accounts imported from an existing PDS keep their handles. Operators setting up a new deployment should review `reservedHandles` on `/admin/clients` before enabling placement, and reserve any additional explicit DNS or service labels before creating those DNS records; see [Reserved handles](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#reserved-handles) and [First run to a serving registry](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#first-run-to-a-serving-registry).

## 0.5.0

### Minor Changes

- 9346c39: Administrators can act on an account from its page in the admin console (`/admin/accounts/<did>`), and every such action records who made it.

  - **Change the email.** The new address is unconfirmed; the password, app passwords, sessions and sign-in link are removed. The administrator types the account's handle to confirm.
  - **Send mail** to the account's primary email.
  - **Delete the account** with its repository and blobs. This cannot be undone. The administrator types the account's handle to confirm. Until now the console had no way to delete an account; every listed administrator now has one.
  - **Authorize recovery** of an operation whose outcome at the PDS or the PLC directory is uncertain. The preconditions in [Supported operator recovery](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md#supported-operator-recovery) still apply.

  Scripts can run the same actions, the takedown and a password change with six new procedures: `setAccountTakedown`, `updateAccountEmail`, `updateAccountPassword`, `sendAccountEmail`, `deleteAccount` and `authorizeAccountRecovery` under `org.hypercerts.entryway.admin.*`. The console has no form for a password.

  Each action stores an audit record with the account, the administrator's DID and role, and the time. The DID is `null` when the shared `ADMIN_PASSWORD` was used, which includes the existing `com.atproto.admin.*` methods. A record never holds a password or the text of a mail. See [Observe](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#observe) for where the records are.

  When an administrator's sign-in fails because their account's sign-in service cannot be reached or refuses, Entryway now logs an error code for it, without the handle or DID that was entered.

  `POST /_operations/recovery` now names a refused authorization `InvalidOperationRecovery` instead of `RequestFailed`.

  No action is needed, and nodes can be upgraded one at a time.

- 16b442f: The **Accounts** page of the admin console (`/admin/accounts`) now lists every account in the fleet, newest first and 50 to a page. Search by full DID, full email address or the start of a handle, and filter by PDS, status or a state that needs attention: a takedown, a takedown the PDS has not confirmed, a departure hold, a move, an arrival or an unfinished operation.

  - Each account has its own page with its email addresses, PDS, status, scheduled deletion, session and connected-app counts, moves and uncertain operations. It never shows passwords, tokens or codes. The takedown form is now on this page.
  - Each PDS page links to the accounts on that PDS.
  - The list and the account page also work before the authority is activated, so accounts imported during bootstrap are visible. Connected-app counts and uncertain operations appear only on nodes that serve accounts.
  - Two new queries return the same data to scripts: `org.hypercerts.entryway.admin.listAccounts` (1 to 100 accounts per page, default 50, continued with `cursor`) and `org.hypercerts.entryway.admin.getAccount`.

  A search term is part of the request URL. If a proxy in front of Entryway logs request URLs, its log records the term, which can be an email address. See [Observe](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#observe).

- d59b3c1: An administrator can move one account to another PDS of the fleet, from the account's page (`/admin/accounts/<did>`) or with `org.hypercerts.entryway.admin.moveAccount`. It needs neither the owner's proof nor a drain of the whole host.

  **The first administrator's move needs a coordinated cutover: start none until every node runs this release.** A node of the previous release cannot read the record that such a move leaves. It answers `409 OperationConflict` to every association and retirement of a host until it is upgraded, and it does so again if you go back to that release. There is no schema change, and as long as no administrator's move was started, nodes can be upgraded one at a time. See [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

  **If your `SERVICE_CONFIG_PATH` file sets `migrationMaxBlobs` or `migrationMaxBytes`, check them before you upgrade.** Each must be a positive whole number without quotes, such as `5000`. Any other value now stops startup with `InvalidServiceConfiguration`; earlier releases accepted it, and then failed or did not limit a move. Most deployments set neither key.

  The page lists what a move does and asks for the account's handle:

  - Entryway signs the change of the DID document with its own rotation key, and refuses the move when the DID does not list that key. The repository signing key and the `#atproto_kem` key change to keys of the new PDS.
  - Every session and app password of the account ends, and so does the browser sign-in at Entryway of every account of the same sign-in identity. The main password stays.
  - The repository and its blobs are copied, Spaces data is not.
  - A move copies at most 1,000 blobs and 256 MiB. An account with more blobs is refused, and nothing is changed. More bytes are found only half-way: the account then stays deactivated until you raise the limit. To raise a limit, set `migrationMaxBlobs` or `migrationMaxBytes` in the `SERVICE_CONFIG_PATH` file of every node and restart the nodes; Entryway then goes on with the move.
  - The source PDS keeps an inactive copy, which blocks its retirement until its retention is released.

  The account's page and `getAccountMove` show the current or latest move, also one that the owner or a drain started. `cancelAccountMove`, or **Cancel move** on the page, gives up an administrator's move that has not started. `getAccount` also returns `move` and `moveDestinations`. The audit records are `admin-move` and `admin-move-cancelled`.

  See [Move one account to another host](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#move-one-account-to-another-host) for the conditions, the recovery of a move that stops, and the rules for cancelling.

- e6b46ab: Administrators can deactivate and reactivate an account, end all of its sessions, and find accounts by more than an exact address.

  - **Deactivate or reactivate** on the account's page (`/admin/accounts/<did>`) or with `org.hypercerts.entryway.admin.setAccountStatus`. Deactivation ends every session and schedules no deletion. Reactivation cancels a deletion that the user scheduled; the page says so first. An account cannot be reactivated while it is taken down or has a departure hold.
  - **Revoke all sessions** on the same page or with `org.hypercerts.entryway.admin.revokeAccountSessions`. The main password and the app passwords still work.
  - **`com.atproto.admin.updateSubjectStatus`** at Entryway now accepts `deactivated`, alone or with `takedown`. Until now it refused a request that held it.
  - **The account list** (`/admin/accounts` and `listAccounts`) filters by confirmed or unconfirmed email. The search also finds accounts by the start of an email address or a DID. A term without `@` or `did:` now matches email addresses as well as handles.

  Each action stores an audit record, of type `admin-deactivate`, `admin-reactivate` or `admin-sessions-revoked`. See [Observe](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#observe) for the search rules and the records, and [Deactivating an account](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#deactivating-an-account) for a change that the PDS does not confirm and for access tokens already issued.

  No action is needed, and nodes can be upgraded one at a time.

- 06ba31b: Nine more stock administrator methods work at Entryway, which answers them from its own data. A PDS behind an Entryway refuses them or does not have the data. Call them with `ADMIN_PASSWORD`, for every PDS, or with a [delegated admin key](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#delegated-admin-keys), for the accounts and invite codes of its PDS only.

  - **Accounts (`read`).** `com.atproto.admin.getAccountInfo`, `getAccountInfos` and `searchAccounts`, by an email address or the start of one; a whole address also finds longer ones that start with it. The answer has the added field `emailConfirmed`. Entryway does not keep when an address was confirmed: `emailConfirmedAt` is the PDS's time when the PDS has the same address, and otherwise the time the account was indexed. When the PDS of an account cannot be read, the request fails.
  - **Invite codes (`invite`).** `com.atproto.server.createInviteCodes`, and `com.atproto.admin.getInviteCodes`, `disableInviteCodes`, `disableAccountInvites` and `enableAccountInvites`. After `disableAccountInvites` nobody can create a code for the account, also not on the **Invites** page. Its existing codes stay valid. Each change in either direction leaves an audit record, `admin-invites-disabled` or `admin-invites-enabled`, with the note of the request.
  - **Handles (`account-write`).** `com.atproto.admin.updateAccountHandle` changes the handle of an account and signs the change of its DID document. The rules are the user's: reserved names, hosted domains and the proof of an own domain hold, and nothing skips them. When the PDS refuses an own domain before the change is saved, the administrator, and now also the user, gets a fixed text instead of the PDS's own. Add administrators and operators by their DID, not by a handle that an administrator of a PDS can give away.
  - **Sessions (`account-write`).** A key can call `org.hypercerts.entryway.admin.revokeAccountSessions`. It ends the sessions of the account and keeps its passwords and the person's browser sign-in. No other `org.hypercerts.entryway.*` method takes a key.

  **Scripts that name an account by its handle need its DID now**, also with `ADMIN_PASSWORD`. Where the lexicon of a stock administrator method has a DID, a handle is refused with `400 InvalidRequest`: in `recipientDid` and `senderDid` of `com.atproto.admin.sendEmail` and in `forAccount` of `com.atproto.server.createInviteCode`. `updateAccountEmail` still takes a handle.

  **This release is a coordinated cutover**, also where another note says that nodes can be upgraded one at a time. A node of the previous release cannot read the record that `disableAccountInvites` writes: it still creates codes for the account, and while an account is disabled it refuses to associate or retire a PDS. Follow [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes), and use `disableAccountInvites` only after every node runs this release. Before you go back to an earlier release, call `enableAccountInvites` for every account that is disabled, also for deleted and departed ones; the [guide](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#stock-methods-for-invite-codes) says how to find them. There is no schema change.

- 7fe8cda: Administrators can take down single records and blobs, and read repositories, through Entryway. Call the stock methods at Entryway with `ADMIN_PASSWORD`, for every PDS, or with a [delegated admin key](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#delegated-admin-keys), for its PDS only. The caller needs no PDS admin password.

  - **Records and blobs (`moderation`).** `com.atproto.admin.updateSubjectStatus` now takes down and restores a record or a blob, and `getSubjectStatus` reads its status. Until now both refused anything but an account. The PDS keeps the state. Each request for a change leaves an audit record of the type `admin-content-takedown`.
  - **Repositories (`read`).** `com.atproto.sync.getRepo`, `getBlob`, `getBlocks`, `getLatestCommit`, `getRecord`, `listBlobs`, `getCheckout` and `getHead`, and `com.atproto.space.getRepo`, `getBlob`, `getLatestCommit`, `getRecord`, `listBlobs`, `listRecords` and `listRepoOps`. They also work for accounts that are taken down or deactivated. Without an administrator's credential they answer `401`; public reads still go to the PDS.
  - **Limits of a read.** 256 MiB for one answer, or `migrationMaxBytes` when it is set, 10 minutes, 30 seconds in which nothing arrives or is taken, and 60 reads a minute for each key, or for each client address with the password. In each process 10 reads of one PDS can be open at the same time, whoever makes them; more get `429`. A node that stops cuts off its open reads. An answer that fails half-way is cut off, so check that a transfer was complete.
  - **Logs.** Each read that Entryway accepts for a PDS writes an `admin.read_proxy` line to stdout. If you alert on unknown log events, add it.

  **Entryway now uses the stored PDS admin password for more.** Until now it served account changes, checks and moves. It now also serves content takedowns and repository reads for whoever holds `ADMIN_PASSWORD` or such a key.

  **A move refuses an account with a blob that its PDS does not hand out**, because it is taken down or missing. Every new move, by the owner, an administrator or a drain, answers `409 MigrationBlobsUnavailable` before anything is changed; until now the account was deactivated and the move stopped half-way. A drain and a move by the owner now also refuse an account with more blobs than `migrationMaxBlobs` before it is deactivated. The owner is told before the code is mailed, and again before it is used up; Entryway makes this check at most 10 times in 10 minutes for each account. In a drain the account keeps the error code and the others go on. While a move is unfinished, Entryway refuses the takedown of a blob of the account with `409 MigrationPending`. Restore the blobs, move the account, and repeat all of its takedowns afterwards: none goes with a move. See [Takedown of a record or a blob](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#takedown-of-a-record-or-a-blob).

  This release is a coordinated cutover, because delegated admin keys add a table that a node of the previous release refuses. Follow [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

- 8c45c8c: Administrators can create, list and disable invite codes on the new **Invites** page (`/admin/invites`), or with `createInviteCodes`, `listInviteCodes` and `disableInviteCodes` under `org.hypercerts.entryway.admin.*`. Until now a code could only be created, one at a time, with `com.atproto.server.createInviteCode`. With `ADMIN_PASSWORD` that method works as before, with three exceptions. It refuses an account whose invites an administrator has disabled. It takes only a DID or `admin` in `forAccount`: with a handle, earlier releases made a code that the account's own list did not show. And it refuses a `hostId`, which it does not act on.

  A code can be bound to one PDS. A sign-up with a bound code is placed on that PDS, ahead of the default placement, and the code is refused for every other PDS. It does not make a PDS accept accounts: while the PDS is disabled, draining or unhealthy, the sign-up is refused. An account that arrives from another server keeps the destination it was prepared for, and a code bound to another PDS is refused.

  **The first bound code, and the first code for an account, need a coordinated cutover: create neither until every node runs this release.** A node of the previous release ignores the binding and accepts the code for any PDS. It also shows an account every stored field of the account's codes, including the DID of the administrator who created them. Both apply again if you go back to that release. There is no schema change, existing codes stay valid for any PDS, and as long as no such code was created, nodes can be upgraded one at a time. See [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

  A PDS operator or a delegated admin key can bring a PDS to at most 10,000 bound codes that nobody has used, disabled ones included. Above that, creating codes answers `409 OperationConflict`. Fleet administrators and `ADMIN_PASSWORD` are not limited.

  An email address is no longer locked out by the code of a failed sign-up. If that code was disabled or is bound to another PDS, a different valid code replaces it, and so does no code when none is required. The held code gets its use back.

  `com.atproto.server.getAccountInviteCodes` now returns only the fields of the stock definition.

  See [Invite codes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#invite-codes).

- ecb3e0a: An admin key can be made for a `did:key` instead of with a secret. Its holder signs each request as a UCAN 1.0 Invocation, and can delegate less to other keys without asking Entryway: fewer methods, a shorter time, or a policy such as one account only.

  - **Turn it on.** Set the new optional `ADMIN_UCAN_SIGNING_KEY`, a secp256k1 private key of 64 hexadecimal characters that `scripts/generate-secrets.mjs` now generates. It must differ from the JWT signing key and the PLC keys. Without it, Entryway makes and accepts no such keys.
  - **Setting, changing or removing it needs a coordinated cutover** of all nodes: a node with another key, or without one, refuses the requests. A new key ends every UCAN grant, so issue them again. Compare `fingerprint.signing.adminUcanDid` on every node.
  - **Create a key** on the page of the PDS with the new field **Delegate key**, or with `audienceDid` in `createAdminKey`, which then answers with `keys` and `delegations`. Entryway shows the delegations once. The new method `getAdminKeyService` tells the DID and the commands to sign for.
  - **Same rules.** Such a key can do what a key with a secret and the same commands can do, on one PDS, and ends in the same cases. The limits on requests count both kinds together. Revoking it ends everything that was delegated from it at the next request.
  - **Limits.** Each Invocation is accepted once and lives at most 300 seconds. The tokens travel in one header of at most 12 KiB and repeat the request, so a long mail needs a key with a secret. Entryway refuses what it does not interpret, also a field in the request that the method does not use and an account that is named by its handle. For an answer of `401`, the log line `admin.key_refused` has the reason.

  Keys with a secret work as before. In the answers of `createAdminKey`, `listAdminKeys` and `revokeAdminKey`, a key has the new field `audienceDid`, which is `null` for them.

  This release is a coordinated cutover, because delegated admin keys add a table that a node of the previous release refuses. Follow [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

  The wire format and the policies are in [Keys for a `did:key`](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#keys-for-a-didkey-ucan), and the replacement of the key in [Replace the UCAN signing key](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#replace-the-ucan-signing-key).

- 0190be1: **An account on a PDS of this Entryway can sign in to the admin console (`/admin`) through Entryway only.** If its PDS names another sign-in server, the console refuses the sign-in with `403` and logs `request.failed` with the code `AdminSignInElsewhere`. An account on a PDS outside this Entryway signs in there, as before.

  The rule holds for administrators and for PDS operators. Most of them notice nothing, because a PDS that is set up for this Entryway already sends them to Entryway. Someone must act in these cases:

  - **A PDS does not name this Entryway.** Its accounts cannot sign in to the console. Run the outbound check on the page of each PDS before you upgrade. If it reports `metadata-mismatch`, have the `PDS_ENTRYWAY_*` settings of the PDS corrected.
  - **The account of an administrator or PDS operator has moved elsewhere, but Entryway still lists it as active.** Run `org.hypercerts.entryway.admin.reconcile` with its `did`. If the account then has a departure hold, give the role to another DID.
  - **The account of an administrator or PDS operator was deleted here.** It cannot sign in to the console any more. Give the role to another DID.

  Keep one administrator whose account is outside this Entryway, or `ADMIN_PASSWORD` for scripts, for the time when Entryway cannot sign anybody in.

  Nodes can be upgraded one at a time, but the rule holds everywhere only once every node is upgraded. Console sessions from before the upgrade stay valid for up to 12 hours. We recommend ending them when every node is upgraded:

  1. Check that `/admin/admins` and the operator groups list only DIDs you know, and remove any other.
  2. Remove each administrator whose account is on one of your PDSes, and add them again. Entryway refuses to remove the last administrator, so with only one, add another DID first. If nobody else can sign in to add the removed DID again, call `org.hypercerts.entryway.admin.addAdmin` with `ADMIN_PASSWORD`.
  3. Remove each PDS operator with such an account from every operator group, and add them again. For someone who is also an administrator, step 2 is enough: adding an administrator ends every session of the DID.

  See [Who can sign in to the console](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#who-can-sign-in-to-the-console).

- 3691cf4: Administrators can create **admin keys** for one PDS, so a script or a stock admin tool no longer needs the shared `ADMIN_PASSWORD`. Fleet administrators can create them for every associated PDS, and PDS operators for their own, under **Admin keys** on the page of the PDS or with the new methods `createAdminKey`, `listAdminKeys` and `revokeAdminKey` under `org.hypercerts.entryway.admin.*`.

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

- f76b09d: PDS operators can now manage the accounts on their PDSes. On an account's page, or with the matching methods under `org.hypercerts.entryway.admin.*`, an operator can take the account down, deactivate or reactivate it, end its sessions, change its email, send it mail, delete it and authorize the recovery of an uncertain request to one of their PDSes. An operator who holds both PDSes can also move an account between them. Setting a password works through `updateAccountPassword` only; the console has no form for it. On the **Invites** page, or with the three invite methods, an operator creates, lists and disables codes for their PDSes.

  As at any PDS, someone who can set an account's email or password can sign in as that account. Each change stores an audit record with the operator's DID and the role `pds-operator`.

  **An operator cannot take over or delete an account that has a role in the console.** Setting the email or the password of a fleet administrator or a PDS operator, and deleting the account, answers `403` to an operator, also for the operator's own account. A member of an operator group counts as well, also while the group has no PDS. A fleet administrator can still do it. An operator can still take such an account down or deactivate it; a fleet administrator can reverse that. Keep one administrator whose account is on no PDS of an operator, or `ADMIN_PASSWORD`.

  **Check an account before you give it a role in the console.** An operator can have set its email or password while it had no role, and may still be able to sign in as it. Before you add an administrator or a group member, look for `admin-password-set` and `admin-email-change` records of that DID, and look again afterwards. An imported account has no such record, although whoever ran its PDS can have chosen its email and password. See [Roles](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#roles).

  - An operator's change ends the sessions, grants and remembered devices of that account. It does not end the person's browser sign-in at Entryway, which can cover accounts on PDSes the operator does not hold. The same change by a fleet administrator still ends it.
  - An operator can reverse a takedown that a fleet administrator applied. While an unfinished move takes an account to a PDS the operator does not hold, the operator can neither take it down nor reverse a takedown.
  - The operator's PDSes and the account's PDS are read again when the change is made. A PDS that was just revoked, an account that just moved, or an operator who was just made a fleet administrator stops it with `403`.
  - An account on another PDS and one that does not exist get the same `403`.

  **Deactivating an account through an app no longer signs the user out of Entryway in the browser.** `com.atproto.server.deactivateAccount` ended the browser sign-in for every account with the same email address, although an app acts for one account only. It still ends all sessions, app access and remembered devices of the deactivated account, so opening that account at Entryway needs a new sign-in. To end the browser sign-in as well, use **Sign out all browsers** in account settings.

  What needs a fleet administrator, and why, is in [Roles](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#roles).

  The sign-up form again shows the invite code that a failed sign-up left behind as fixed when the code is valid for any PDS, because a different code is refused then. A code for one PDS can still be replaced.

  This release is a coordinated cutover, because operator groups add tables that a node of the previous release refuses. Follow [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

- d8ba0bf: Administrators can define operator groups on the new **Operator Groups** page (`/admin/operators`). A group has members, added by handle or DID, and the PDSes granted to it. Its members can sign in to the console and manage the accounts on those PDSes.

  Scripts can do the same with nine new methods under `org.hypercerts.entryway.admin.*`: `listOperatorGroups`, `getOperatorGroup`, `createOperatorGroup`, `updateOperatorGroup`, `deleteOperatorGroup`, `addOperatorGroupMember`, `removeOperatorGroupMember`, `grantOperatorGroupPds` and `revokeOperatorGroupPds`.

  **This release is a coordinated cutover**, also where another note says that nodes can be upgraded one at a time. It adds three tables, `operator_groups`, `operator_group_members` and `operator_group_pds_grants`, and a node of the previous release refuses the migrated database. Back up the database and follow [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes). Existing data is unchanged.

- 9536b0e: Members of an operator group that has a PDS can now sign in to the admin console (`/admin`) with their AT Protocol account. They see the status and health of the group's PDSes and the accounts on them. Every page and method for the whole fleet answers `403`. An operator never sees accounts, email addresses or operations of another PDS, including accounts that share an email with one of theirs, and gets the same `403` for an account on another PDS and for one that does not exist. See [Roles](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#roles).

  - Removing a member, revoking a PDS or removing an administrator takes effect at the next request. A DID that loses its last role gets `403` once, with the reason, and is signed out. Before, a removed administrator was sent to the sign-in page at once.
  - A new role needs a new sign-in. Adding an administrator ends every console session of that DID, so an operator who becomes an administrator signs in again.
  - Two new queries under `org.hypercerts.entryway.admin.*` return the same status to scripts: `listPdsHostStatuses` and `getPdsHostStatus`.
  - Every administrative change, made or refused, writes an `admin.action` log line to stdout with the administrator's DID and role, the method or page, the operation ID and the outcome. It holds nothing that was sent. If you alert on unknown log events, add it.
  - `resolveHandle`, `addAdmin` and `addOperatorGroupMember` answer `HandleResolutionFailed` instead of `RequestFailed` when a handle cannot be looked up (status 502, unchanged).

  This release is a coordinated cutover, because operator groups add tables that a node of the previous release refuses. Follow [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

- 28d304e: Extend readiness diagnostics, operator status endpoints, abuse controls, and outage error handling:

  - **Operator readiness diagnostics (`GET /_ready`):** Mount `/_ready` before admission so authenticated operators receive HTTP 503 with structured `status`, `reason`, `dependencies`, and (in serving phase) `recovery` counts even while draining, missing keyring keys, or disconnected from the database.
  - **Operator operation and account diagnostics:** Add `GET /_operations/pending` and `POST /_operations/account-diagnostics`, and add `diagnosticCategory` and `pendingOperation` to `POST /_operations/status` for secret-free recovery, mail outbox, and independent recovery diagnostics without direct SQL.
  - **Diagnostic precision and error redaction:** Distinguish `ExpiredToken` from `InvalidToken` on protocol confirmation challenges (including PLC signing), add actionable staged-arrival readiness messages for missing repository data, incomplete blobs, and pending DID publication, and mask unexpected 5xx error messages across application error boundaries.
  - **Fleet-wide administrator and authentication abuse controls:** Add shared database-backed IPv6 `/56`-normalized failure rate limiting (`30` failures / 15m with `Retry-After`) across Basic administrator routes, verify deletion proofs before account or password checks in `com.atproto.server.deleteAccount`, and add per-IP limits, cross-replacement hourly lockouts, and per-DID hosted handle limits (`10` / 5m) while keeping valid security proofs uncounted.
  - **Outage OAuth CORS and error responses:** Update shipped ingress (`ingress/Caddyfile`) and application lifecycle 503 refusals to emit CORS headers and OAuth-shaped `temporarily_unavailable` JSON on `/oauth/*` and `/.well-known/oauth-authorization-server`.

- e9ed6ba: Add fail-closed restore and trust-rotation guards, plus operator backup verification and PLC key-rotation scripts:

  - **Authority identity and SQLite integrity guards on startup:** Fail startup with `AuthorityIdentityConflict` when stored host manifests belong to a different `OAUTH_ISSUER_URL` or `SERVICE_DID`, and run `PRAGMA quick_check` (`DatabaseIntegrityConflict`) and `PRAGMA foreign_key_check` (`SchemaConflict`) when opening existing SQLite databases.
  - **Registry `"trust"` successor revisions and `/_ready` mismatch visibility:** Fail closed on authenticated host placement when `JWT_PUBLIC_KEY_HEX` or `PLC_ROTATION_KEY_DID` diverges from active manifests, and list affected host IDs under `custody.trustMismatchedHostIds` on `GET /_ready`.
  - **Trust-only rotation and stock arrival guard:** Allow staging, checking, and promoting a `"trust"` successor revision without dummy credential or mode edits, and fail stock incoming arrivals with HTTP 409 `OperationConflict` when Entryway's hot PLC key no longer matches their approved keys.
  - **Operator backup and PLC rotation CLIs:** Ship `scripts/authority-backup.mjs` (WAL-safe SQLite backup and read-only SQLite and PostgreSQL schema, migration-journal, trust, and AES-256-GCM keyring verification) and `scripts/rotate-plc-keys.mjs` (in-place hot and offline PLC key replacement with `If-Match` preconditions and `[optional user, operator offline, Entryway hot]` slot priority) in the container image. See [Backup, restore, signing keys, and rollback](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/backup-and-recovery.md).

- 222e205: Apps that call Entryway's XRPC methods now receive the error names a stock PDS sends, or the standard XRPC names, so they can act on them instead of seeing `RequestFailed` or `InvalidToken`. Callers and alerts that matched the old names need updating:

  - `AppPasswordAlreadyExists`, `AppPasswordLimit`, `AuthFactorTokenUnsupported`, `RegistrationProvenanceInvalid` and `IncorrectKemKey` are no longer replaced by `RequestFailed`.
  - A request body that is not valid JSON answers 400 `InvalidRequest`, one over 64 kB answers 413 `PayloadTooLarge`, and an unsupported charset or encoding answers 415 `UnsupportedMediaType`. These are the standard XRPC names for those statuses; a stock PDS sends the parser's own names. The message no longer quotes the body.
  - A DPoP-bound OAuth call that fails answers with the OAuth error name (`invalid_dpop_proof`, `invalid_token` or `use_dpop_nonce`) and its `WWW-Authenticate` header, including for a revoked token. Previously these were `InvalidToken` with no header for a revoked token. A request whose `Authorization` header cannot be read now answers 400 `invalid_request` instead of 401.
  - A failure of Entryway's own database while checking a DPoP-bound token keeps its own status (500, or 503 `AuthorityBusy` with `Retry-After`) and no `WWW-Authenticate` header, so clients do not read it as an invalid token. A token whose account has no current PDS answers 403 `AccountUnavailable`.
  - `createAccount` with a handle on a domain this service does not host answers `UnsupportedDomain` instead of `InvalidHandle`.
  - The `code` of `request.failed` log lines now carries these names where it carried `RequestFailed` before, so alerts keyed on that code change.

### Patch Changes

- 9f3ae58: `com.atproto.admin.sendEmail` no longer answers `413 PayloadTooLarge` to a mail within the limit of 16,000 characters. A client that writes other characters than ASCII as `\uXXXX` escapes, as Python does by default, could exceed the 64 KB limit of a request body with such a mail. The limit of this method is now 105,728 bytes (about 103 KB); that of the other methods is unchanged. No action is needed.
- 65032d6: In the admin console, taking an account down, reversing a takedown and authorizing the recovery of an operation now need a checked box that names the account, like the other actions on the account's page. Until now one click took an account down. The `org.hypercerts.entryway.admin.*` and `com.atproto.admin.*` methods are unchanged.

  No action is needed, and nodes can be upgraded one at a time. If a form that was opened before the upgrade answers "Check the box that names the account to confirm.", reload the page.

## 0.4.0

> **Important:** This release is a coordinated cutover for multi-node deployments. It adds two columns to `accounts`, adds the `pds_host_key_rotations` and `pds_host_key_rotation_items` tables, and introduces sign-in endpoints (`/auth/remembered-login`, `/auth/another-account`, `/auth/choose`) that older nodes reject. Back up the database before deploying, and replace all nodes together instead of rolling one at a time. See [Cut over to a release that changes the schema](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#cut-over-to-a-release-that-changes-the-schema) and [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

### Minor Changes

- 7a90cea: Operators can apply or reverse account takedowns at Entryway through `com.atproto.admin.updateSubjectStatus` or the new **Accounts** page (`/admin/accounts`), and read status with `com.atproto.admin.getSubjectStatus`. Record and blob takedowns remain on the PDS.
  - Changes take effect immediately at Entryway (ending all sessions and tokens) and sync to the PDS asynchronously, returning `503 PdsTakedownPending` until confirmed. Taken-down accounts return `401 AccountTakedown` on `createSession`, or a two-hour `com.atproto.takendown` session when `allowTakendown: true` is passed.
  - Existing PDS imports preserve takedowns (`takenDown: true` in exports) and report `PdsTakedownMismatch` on live verification drift. Always apply takedowns through Entryway, not directly on the PDS. See [Account takedown](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#account-takedown).
- fcc9dcb: Administrators can manage hosted handle domains from **Clients & Settings** (`/admin/clients`) or `updateRuntimeSettings` (`serviceHandleDomains`, 1–20 lowercase leading-dot domains; first is the sign-up default). Changes apply without restart; leaving the field blank reverts to `SERVICE_HANDLE_DOMAINS`.
  - Configure wildcard DNS and TLS before adding a domain. Domains in use cannot be removed and return `HandleDomainInUse`.
- fcc9dcb: Onboarding an existing PDS can now add Entryway's hot and offline recovery PLC rotation keys to imported `did:plc` accounts. Provide only the file reference `keyRef` on the host page or through `setPdsRotationKey` (reading `<hostId>.<keyRef>.key` from `PDS_ROTATION_KEY_DIR`, or `PDS_ROTATION_KEYS` where files cannot be mounted; do not set both).
  - Existing rotation keys stay intact. `completePdsImport` returns `409 PdsRotationKeyRequired` until a key is stored, and excluded accounts are logged as `pds-key-rotation.excluded` with a CSV export on the host page. Use `discardPdsRotationKey` to remove the stored encrypted copy, and delete the key file or env var from every node once stored.
- fcc9dcb: `scripts/export-pds-accounts.mjs` now exports every account regardless of state, including taken-down and pending-deletion accounts. The summary fields `skippedTakedown`, `skippedDeleting`, and `skippedInvalid` are removed. Exports now fail without writing a file if any account has invalid fields or if an HTTP listing is malformed or repeats a cursor. See [Onboard an existing stock PDS](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#onboard-an-existing-stock-pds).
- e212751: Entryway now rate-limits `POST /oauth/par` (`429 rate_limit_exceeded` with `Retry-After`) per 5-minute window: 3000 per confidential client, 50 per public client per IP, and 3000 per IP across all clients (IPv6 by `/56`). Counters are per node in memory; ensure `TRUSTED_PROXIES` is set accurately so users do not share a single proxy budget.
  - Every node also prunes expired OAuth rows each minute: unopened pushed requests 10 minutes after expiry, opened pushed requests 24 hours after expiry, replay records 10 minutes after lapse, and sign-in flows 24 hours after start. Code exchanges now look up a single request instead of scanning all rows.
- 5513df2: Operators can permanently delete accounts at Entryway with `com.atproto.admin.deleteAccount` using administrator Basic credentials (`admin:<ADMIN_PASSWORD>`). Other credentials return `401 AuthRequired`. Do not call `deleteAccount` directly on the PDS, because it leaves Entryway out of sync.
  - Calls are idempotent (`200`), allow deleting taken-down accounts, and log a `security:events` record (`admin-delete`). Unknown or departed DIDs return `404 AccountNotFound`, active migrations return `409 MigrationPending`, departure holds return `409 DepartureHeld`, and unconfirmed PDS deletions return `503 PdsDeletionPending`. See [Account deletion by an operator](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#account-deletion-by-an-operator).
- ecdc0eb: Users can set a domain they own as their handle through the account console or `com.atproto.identity.updateHandle` after verifying ownership via DNS TXT (`_atproto.<domain>`) or `https://<domain>/.well-known/atproto-did`. Both Entryway and the PDS need outbound DNS (TXT) and HTTPS. Checks are limited to 10 per account per 5 minutes; handle changes also accept uppercase letters and deactivated accounts. See [Handles on a user's own domain](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#handles-on-a-users-own-domain).
- a935b1a: Entryway rejects service tokens from a PDS outside the fleet for account methods with `401 InvalidToken` as soon as the DID document points elsewhere or lists no PDS (except `deactivateAccount` without `deleteAfter`, so moves can finish). Once departure is recorded, all methods return `401 AccountNotFound`.
  - Accounts with an unconfirmed email now update their address on the new `/recover/email` page using handle or DID, main password, and an emailed code. `requestEmailUpdate` and `updateEmail` return `400 InvalidRequest` directing callers there. Updating the address ends existing sessions and app passwords. See [Data model and custody](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md).
- 06febce: Reserved handles are now configurable on **Clients & Settings** (`/admin/clients`) or through `updateRuntimeSettings` (`reservedHandles`, up to 500 lowercase labels). Unset defaults to `admin` and `auth`; an empty array reserves nothing. New sign-ups, handle changes, and incoming migrations return `409 HandleNotAvailable` for reserved names. The four hard-coded `entryway.test` names are removed, so reserve your service hostnames explicitly.
- 9713335: Scheduling account deletion now requires an emailed code in account settings under **Account status and deletion** (7, 30, or 90 days, plus main password if set). Scheduling ends app sessions and app passwords; reactivating cancels the deletion, and deactivating again no longer clears the date.
  - `com.atproto.server.deactivateAccount` with `deleteAfter` now returns `400 InvalidRequest` for all callers (including PDS-forwarded calls) and makes no change. Leave `deleteAfter` out to deactivate without deleting. See [Scheduled deletion](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#scheduled-deletion).
- fc96833: Sign-in, code, handle, consent, and email screens now match the ePDS layout and present the service as **Certified** (admin screens, operator mail, and logs keep **Entryway**).
  - **Users:** `/oauth/authorize` shows remembered accounts first; the code page masks email addresses; only trusted clients display custom names and logos; and consent pages always show the full client ID.
  - **Applications:** Trusted clients' `branding.css` now applies properly under the Content Security Policy (CSP). Authorization requests whose permission sets and space declarations exceed 64 KiB fail with `invalid_scope`.
  - **Email:** Sign-in mail uses "Your Certified sign-in code", bare `MAIL_FROM` addresses send as `Certified <address>`, and each message carries a unique `X-Entity-Ref-ID` to prevent threading.
  - **After upgrading:** On **Clients & Settings** (`/admin/clients`), set `termsOfServiceUrl` and `privacyPolicyUrl` (HTTPS, max 2048 chars; both required to show links), optionally set **Code length** to `6` (default `8`), and add a display name to `MAIL_FROM` if you do not want `Certified`.
- 06febce: The supported reference PDS is now `@atproto/pds` 0.7.1. Staged incoming migration can now be enabled per host on stock 0.7.1 or later. Upgrading an existing PDS data directory is one-way—back it up before upgrading.

### Patch Changes

- ecdc0eb: Incoming migrations now reject domains that do not point to the migrating DID. Handles must be a free, unreserved 3–18 character label under a hosted domain, or a domain verified via DNS TXT or HTTPS file. Existing prepared arrivals are unaffected.
- 4654abb: The consent page now always displays the application's full client ID and shows a self-declared name only for trusted clients. Add verified client metadata URLs to `OAUTH_TRUSTED_CLIENTS` or **Clients & Settings** (`/admin/clients`) to display custom names, branding, or skip-consent flows.
- d248412: Email-code sign-in now works while an incoming migration is paused (previously returned `404 Account not found`) and displays an unfinished-migration notice at `/login` and during authorization. Accounts remain restricted until activated.
- 3fac476: Entryway now sends `If-Match: "<prev-cid>"` on PLC updates it submits itself (matching `@atproto/pds` 0.7.1 and `@did-plc/lib` 1.0.0) without retrying `sendOperation` blindly. Key rotation checks the live head and retries on `PlcRejected`; handle changes, incoming handoffs, staged cutovers, and retained returns rely on operator recovery when the head moves. See [Shared operations](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md).
- 916db4b: Incoming arrivals held by a handoff that the source has overtaken now release automatically when the owner selects **Resume saved steps** or the tool repeats the exact handoff, provided the directory cannot accept the handoff. Entryway returns `409 IdentityConflict` and frees the DID, handle, and email so the arrival can be prepared again.
- 3524064: `com.atproto.server.updateEmail` now rejects `emailAuthFactor` with `400 InvalidRequest` before sending mail or consuming a token. PDS-forwarded `com.atproto.admin.sendEmail` now delivers to taken-down recipients and sends HTML content with a plain-text copy (plain content stays unchanged). See [Operator mail format](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md#operator-mail-format).
- fed88d7: Password sign-in and session refresh (`createSession`, `refreshSession`, `getSession`) now time out PLC directory reads after 3 seconds, omitting the optional `didDoc` and logging `session.did-doc-omitted` instead of failing or hanging. PDS-forwarded account methods that require PLC verification now return `503 UpstreamUnavailable` instead of `401 InvalidToken` during directory outages. See [PLC directory outages](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md#plc-directory-outages).
- fd43abe: Incoming handoffs overtaken by a source change now return `409 IdentityConflict` without claiming the DID, handle, or email. `/incoming` now displays the unresolved-request notice for any dispatched request without a recorded outcome, including handoffs.
- c9b5231: Short-lived tokens Entryway signs for PDS requests now expire after exactly 30 or 60 seconds instead of occasionally lasting one second longer.

## 0.3.0

### Minor Changes

- 60794ca: Users no longer choose their data server in the web interface.

  - The signup form has no data server field; Entryway places each new account by the configured host order. A `pdsId` posted to the form is ignored.
  - In `random` handle mode the account is created right after email verification even when several data servers are eligible.
  - Account settings can no longer start a data server migration. A migration already saved and unfinished can still be continued there.
  - XRPC `com.atproto.server.createAccount` and the `org.hypercerts.entryway.migration.*` methods are unchanged and still accept `pdsId`.
  - No configuration or database change is required.

### Patch Changes

- b14873b: Reconciliation now completes an interrupted signup that recorded how its data
  server was chosen (XRPC `createAccount` and `random` handle mode). Such a signup
  stayed `OperationPending`. No operator action is needed beyond the usual
  reconcile run.

## 0.2.0

### Minor Changes

- 0d7bcb3: Browser account access now resolves only through an established DID-to-user binding; matching email addresses no longer select an account. No migration: existing active accounts without a binding need an explicit trusted repair before browser access, and no repair command exists. See [identity custody](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#1-account-identity-and-ownership).
- 2460635: Users with several DID bindings can choose which account to use after email OTP verification, before OAuth authorization continues.
- 376aefc: Account settings confirms identity with an emailed eight-digit code instead of forcing a new sign-in. Direct callers of password and recovery-email operations still get `403 ReauthenticationRequired` when the session is not recent. No operator action or migration; see [Confirm it's you](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#confirm-its-you).
- 31b5477: Account settings require an explicit account choice for email identities linked to several DIDs. No migration or configuration change.
- 55219bb: Revoking an app grant now blocks earlier OAuth approvals and codes from issuing tokens; existing access tokens stay valid until expiry. This release needs a coordinated cutover: old and new nodes must not serve together, because mixed nodes enforce revocation inconsistently. See [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes). Clients with unredeemed pre-upgrade codes must restart authorization.
- 1d8c2d7: Replaces the PDS registry CLI (`scripts/pds-registry.mjs`, removed) with a web admin at `/admin` and `/xrpc/org.hypercerts.entryway.admin.*` endpoints, signed in through AT Protocol handle OAuth. Set `ADMIN_SEED_DID` to seed the first administrator; `ADMIN_PASSWORD` remains only as a headless/bootstrap XRPC fallback. Existing databases upgrade automatically at startup with no data loss.
- 2dbd6e5: The admin interface now flags PDS hosts that need reauthorization after a verifier policy change (for example a `PDS_REGISTRY_TARGETS` change). See [Reauthorize after a verifier policy change](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#reauthorize-after-a-verifier-policy-change).
- 74a2533: Admin XRPC methods now have Lexicon schemas (see [`lexicons/README.md`](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/lexicons/README.md)) and return distinct error names instead of `RequestFailed`, with unchanged HTTP statuses. **Incompatible:** five JSON endpoints moved and the old paths no longer exist; update scripts and the sample client:

  | Old path                      | New method                                                        |
  | ----------------------------- | ----------------------------------------------------------------- |
  | `POST /signup/request-code`   | `POST /xrpc/org.hypercerts.entryway.signup.requestCode`           |
  | `POST /migration/request`     | `POST /xrpc/org.hypercerts.entryway.migration.requestMigration`   |
  | `POST /migration/status`      | `POST /xrpc/org.hypercerts.entryway.migration.getStatus`          |
  | `POST /admin/reconcile`       | `POST /xrpc/org.hypercerts.entryway.admin.reconcile`              |
  | `POST /admin/scope-reference` | `POST /xrpc/org.hypercerts.entryway.admin.registerScopeReference` |

  `getStatus` now returns `404 NotFound` instead of a `null` body when there is no managed migration, and `reconcile` returns `{"results": [...]}` or `{"observation": {...}}` instead of a bare array or object.

- 616fdb7: OAuth clients can offer "Sign in with Atmosphere" by declaring `epds_handle_login_url` in client metadata (absolute `https:` URL; invalid values are ignored). No setting or variable is involved.
- 6afb996: Entryway sends signup codes and security tokens through the configured mail relay (authenticated SMTP over TLS). See [SMTP settings](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md#smtp-delivery-configuration).
- 2914bce: Adds PostgreSQL-only limits on authority-lock waits: `DATABASE_LOCK_WAIT_MS` (default `15000`), `DATABASE_TRANSACTION_IDLE_MS` (default `30000`) and `DATABASE_STATEMENT_TIMEOUT_MS` (default `30000`). Out-of-range values, or any of them with SQLite, fail startup with `InvalidDatabaseConfiguration`. Old and new nodes can serve together, so a rolling upgrade one node at a time is safe; until all nodes are upgraded, a stalled transaction on an old node can make upgraded nodes fail with `AuthorityBusy` (HTTP 503). See [Authority-lock limits](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#authority-lock-limits).
- 5299350: Container images (`ghcr.io/hypercerts-org/hypercerts-entryway/entryway` and `.../ingress`) are now published once per commit from `staging`, `vX.Y.Z` tags or a manual `Candidate images` run. Deploy by the digest in the run summary; publishing does not deploy. See [Releasing](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/RELEASING.md#candidate-images).
- fb38b04: Adds trusted-client OTP email templates (`email_template_uri`, `email_subject_template`) and Admin UI management of allowed template domains (`emailTemplateAllowedDomains`).
- 9ff8e13: `GET /_ready` now returns a `fingerprint` object (also logged in `entryway.started`) so you can compare what nodes loaded at start; equal `fingerprint.digest` means equal values for the covered inputs only, not `ADMIN_PASSWORD`, private signing keys, SMTP or tuning variables. `secrets.dpop` and `secrets.session` are `null` unless the secret is in the 64-hex form `scripts/generate-secrets.mjs` produces, so the fingerprint then cannot show whether nodes agree on it. A node whose `fingerprint.authority` differs from `authorityPhase.phase` started before activation and needs a restart. `/_ready` still requires `ADMIN_PASSWORD`; `/_readyz` and `/_health` are unchanged.
- 3e4074c: Adds a root `Dockerfile` for the Entryway image (uid 1000, `PORT` default `3000`; `node scripts/generate-secrets.mjs` is included). Allow a stop grace period of 20 seconds or more. Each of `PDS_REGISTRY_KEYRING`, `PDS_REGISTRY_TARGETS`, `PDS_REGISTRY_CA` and `PDS_HEALTH_CONTACTS` can be set as content or through its `_FILE` variable, never both; setting both exits 1.
- 4523155: Adds `ingress/Dockerfile` and `ingress/Caddyfile`, a Caddy proxy for platforms that terminate TLS at their edge (on Railway, set `RAILWAY_DOCKERFILE_PATH=ingress/Dockerfile`). It listens on `PORT` (default `8080`), takes `ENTRYWAY_UPSTREAM` as `host:port`, and should be the only public service, with `/_readyz` as healthcheck. **Security:** it trusts every peer in private ranges, so a client-sent `X-Forwarded-For` is ignored only if the platform edge appends the address it received, and only for requests arriving through that edge. Any other service on the private network can send any address, so run the ingress beside services you control; verify with the forged-header probe in [Verify a new deployment](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#verify-a-new-deployment), step 8. If the platform proxy is not on a private network, set `TRUSTED_PROXIES` to its range (this replaces the defaults). See [Browser access to XRPC](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md#browser-access-to-xrpc).
- ec14dc2: Adds a public-only recovery key (`plcRecoveryKeyDid`, distinct from the hot key) and PLC custody hardening for new accounts. **Requires a fresh database; no existing-database upgrade.** Public references do not prove private-key custody or recovery readiness, and full public migration and disaster recovery remain unqualified.
- 273e4bc: Adds shared database authority, durable account-operation recovery and a bounded deployment lifecycle. **Start with fresh authority state:** there is no upgrade path from earlier internal databases. Choose `DATABASE_BACKEND=sqlite` (default) or `postgresql` (requires `DATABASE_URL`; SQLite stores its file under `STATE_DIRECTORY`, default `/data`), and `DEPLOYMENT_MODE=single-node` (default) or `multi-node` (PostgreSQL, same canonical issuer and signing configuration). Route ingress using `/_readyz`; set `DATABASE_PROBE_TIMEOUT_MS` (default `2000`) and `SHUTDOWN_TIMEOUT_MS` (default `15000`); run `node dist/src/main.mjs` under a signal-forwarding supervisor. A lost or ambiguous PDS response keeps the operation pending, and retry or lease expiry alone does not clear it: use the administrator recovery endpoints only after isolating the old dispatcher and establishing upstream completion/drain (attestations are trusted operator assertions). Moderation coordination and a known credential-lifetime boundary defect remain unresolved. SMTP uncertainty can duplicate mail. See [database configuration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md), [deployment configuration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md), [recovery procedure](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md#supported-operator-recovery) and [implementation limits](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/implementation-assessment.md#known-limits).
- eee6eaf: Adds `DATABASE_POOL_MAX` (default `10`, PostgreSQL only): pooled connections per process. Size `max_connections` per the [connection budget](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#connection-budget).
- ac6fdd1: Host drains no longer select accounts with a settled public departure (status `departed`); retiring their source host answers `PdsRetirementBlocked` until retention is released. Nothing sets `departed` yet, so no operator action is needed.
- 53dce31: Entryway now records departure holds in a new `account_departure_holds` table when a departure fails local settlement qualification. Held accounts are skipped by host drains and block retention release until an operator reconciles them. Additive migrations run automatically at startup. See [Data model and custody](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) and [PDS registry operations](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#inspect-retirement-blockers-and-reference-reconciliation).
- 4375661: Associating or retiring a host is no longer wrongly refused as unmapped after Entryway signed an operation for an account's holder. No operator action.

- 624c28b: Entryway-signed moves now call the destination's `com.atproto.server.reserveKemKey` and name the key `#atproto_kem`. A destination without the method gets a move with no KEM key; any other failure stops the move before signing (`AccountUnavailable` 502 for incoming arrivals, `OperationRecoveryRequired` 409 for external imports). Fresh schemas add `arrival_reservations.kem_key`; there is no upgrade migration, so recreate databases.

- 3a92865: Onboard existing populated Bluesky reference PDS instances in place with `attestPdsHost` `onboardingMode: "existing-stock"`; existing `{ emptyStock: true }` automation is unchanged. `activateAuthority` returns HTTP 409 `AuthorityPhaseImportPending` until every host's import completes, and `stage-successor` and `promote` return 409 `PdsModeChangeBlocked` while an import is open or pending. `trustUnconfirmedEmails` defaults to `false`; set it only if you verify email ownership out of band. See [Onboard an existing stock PDS](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#onboard-an-existing-stock-pds). This release adds tables and columns that advance `schema_identity`; older nodes return 503 on `/_readyz` once the first upgraded node migrates, so multi-node deployments require a **coordinated cutover**. See [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

- a237ffa: The synthetic external-migration workflow on a registry authority now reserves the exact destination host revision before the first destination signing-key request. Fresh database schemas change; recreate disposable databases.

- 4331715: A node receiving `SIGTERM` or `SIGINT` now keeps serving briefly (`/_readyz` answers 503 `draining`) so a stop behind the ingress fails no request. New `SHUTDOWN_WITHDRAWAL_MS` (default `5000`, `0`–`30000`; keep it at or above `ENTRYWAY_HEALTH_INTERVAL` plus `ENTRYWAY_HEALTH_TIMEOUT`; `0` restores immediate close). Every stop takes about 5 seconds longer and the wait counts inside `SHUTDOWN_TIMEOUT_MS`, leaving 10 of 15 seconds by default; raise it and your platform's stop timeout to keep 15. Startup fails with `InvalidLifecycleConfiguration` unless `SHUTDOWN_WITHDRAWAL_MS` is below `SHUTDOWN_TIMEOUT_MS`, so set both if the latter is `5000` or less.

- 6fe2b1d: Add signup handle modes. Clients set `epds_handle_mode` (`picker`, `random` or `picker-with-random`) in client metadata or on the `/oauth/authorize` URL; otherwise the Admin setting `defaultHandleMode` applies (default `picker-with-random`, set under **Clients & Settings**; no environment variable).

- c0c0cf9: Fresh database schemas add durable storage for dormant incoming arrivals. Initialize fresh state; this is not an upgrade procedure. No public route, credential signing or activation is added.

- 5aa1bf4: Operators can see and approve an incoming arrival's pending recovery with `POST /_operations/status` (resource `arrival:<did>`) and `POST /_operations/recovery`, using the same administrator credential. Without approval the arrival keeps returning `OperationRecoveryRequired`. See [shared operations](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md#supported-operator-recovery).

- d8f627f: Adds dormant code for provisioning a pending destination account from a prepared incoming arrival. No route is mounted, so there is no behavior change and no arrival becomes active.

- a0aea85: Entryway now accepts an existing account from an external PDS; the incoming routes are mounted on every deployment with no opt-out and no new configuration key. Fresh schemas add one nullable column (the recovery key). Multi-node PostgreSQL deployments are not qualified for incoming migration, and complete data transfer is not certified. Known defects: browser email sign-in for a pending account answers 404 instead of the pending page, and a handoff signed before the source's PLC head moved still claims the arrival and cannot be released by cancel or operator recovery. If a user stops after the handoff and no destination account is created, the Entryway rotation key stays on their DID until they remove it through their source PDS. From the identity move until activation the account is unavailable to the network, and replacing credentials does not revoke an already-issued access token (valid for up to five minutes). See the [incoming migration guide](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/incoming-migration.md).

- e03fd8e: Add `CLIENT_IP_HEADERS` to `ingress/Caddyfile` (default `X-Forwarded-For`). On Railway, set `TRUSTED_PROXIES=100.64.0.0/10` and `CLIENT_IP_HEADERS=X-Real-IP`, then verify with [Verify a new deployment](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#verify-a-new-deployment), step 8.

- 3de17db: Browsers now get a branded "unavailable" page when the ingress (`ingress/Dockerfile`) refuses a request; API clients still get JSON. See [deployment](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md).
- 3ad3c75: With `DEPLOYMENT_MODE=multi-node`, a node whose registry keyring lacks a key that stored PDS credentials reference now stops being ready (503) instead of failing requests with 500, until restarted with a complete keyring. Administrator commands needing the missing key fail with 503 `PdsRegistryKeyUnavailable`. Single-node deployments are unchanged.

  Operator action:

  - During keyring rotation, restart every node with the new keyring before you stage hosts or run `rewrapKeyring`.
  - Never remove, or roll back to the old keyring, the last node holding a referenced key: every node withdraws and the ingress answers 503 to all requests. Roll forward instead.
  - If the key bytes are lost, restore the database from a backup taken before the row was written.

  See [Rotate the registry keyring](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#rotate-the-registry-keyring). The readiness check compares key IDs only, not key bytes.

- 7a2a991: Managed PDS migration now holds placement when source deactivation is not observed or the target repository does not verify. Uncertain PLC publication requires observation-based recovery; a conflicting PLC head requires operator reconciliation. Never activate both hosts or overwrite repositories.
- 5243656: Entryway now verifies and settles cooperative public departures for accounts with a completed `plc-sign` release, marking them `departed` and revoking local credentials and sessions. Departures without an Entryway `plc-sign` release are not yet verified or settled. Non-qualifying departures are not yet held and are not excluded from host drains.
- fa722ed: Multiple DIDs can now share a primary email, and one verified Better Auth user can bind several DIDs. **Breaking:** the fresh SQLite and PostgreSQL schemas change, with no automatic upgrade for existing databases.
- d948395: The ingress (`ingress/Dockerfile`) can now front several Entryway nodes: `ENTRYWAY_UPSTREAM` takes space-separated `host:port` values, and single-upstream deployments need no change. New variables: `ENTRYWAY_LB_POLICY` (`least_conn` default, or `round_robin`), `ENTRYWAY_HEALTH_INTERVAL` (`2s`) and `ENTRYWAY_HEALTH_TIMEOUT` (`3s`; keep above `DATABASE_PROBE_TIMEOUT_MS`).

  Behaviour change: with no ready upstream the ingress answers 503 itself. After `Activate authority`, every bootstrap-started node stops being ready until one restarts, so treat activation and restart as one maintenance step. See [Deploy on Railway](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#deploy-on-railway).

- 572edaa: Entryway runs on Node.js 26 LTS. Source installs need Node.js 26 or later (`engines.node` `>=26.15.1`); install it before upgrading. Data and configuration are unchanged, so nodes can be upgraded one at a time.
- cd6f025: OAuth apps calling email-update, account-deletion, app-password, `activateAccount` and similar endpoints now get stock PDS `403` refusals, including `403 ScopeMissingError` for a missing granted permission, replacing the earlier `403 InsufficientScope` for OAuth credentials. `deactivateAccount` still succeeds when the app was granted `account:status?action=manage`. Legacy app-password tokens still get `InsufficientScope`.
- 7f5c90e: New accounts skip consent when signing up through a trusted app whose metadata sets `epds_skip_consent_on_signup: true`. Set trusted apps with `OAUTH_TRUSTED_CLIENTS` (comma-separated `https` client metadata URLs). It replaces `trustedClientIds` and the built-in default, so list every trusted client; a non-`https` URL stops startup. See [client trust and signup consent skip](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#client-trust-and-signup-consent-skip).
- 9fbb923: Replaying an OAuth authorization code still fails with `invalid_grant` but no longer signs the browser out; the consent screen now describes `space:` permissions. Nodes can be upgraded one at a time; no migration runs, and until all nodes are upgraded `space:` permissions are kept only on new nodes. See [Login and application authorization](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#login-and-application-authorization).
- a642ec0: OAuth apps can start an email-first sign-in by adding `login_hint=<email>` to the `/oauth/authorize` redirect URL only; a pushed authorization request still accepts only a handle or DID, and such a hint takes precedence. No code is sent if this browser can sign the account in without one. See [email hint sign-on](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#5-login-and-application-authorization).
- 0117ea1: A handle or DID `login_hint` for an unremembered account now goes straight to the code step, except for unknown hints, accounts without email, `prompt=create` and `prompt=select_account` from trusted or confidential apps, which show the sign-in page; automatic codes are limited to two per account per ten minutes. An email `login_hint` matching one active account remembered here within seven days sends no code. A code sign-in always shows the consent screen. See [client trust and consent skips](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#client-trust-and-signup-consent-skip).
- 357e6a4: A remembered OAuth device older than seven days now requires an email code, and the selected account stays fixed through authentication and restarts.
- f2f1d69: New optional `OPERATION_LEASE_MS` sets the shared-operation lease (default 120000 ms; integers 5000 to 600000, else startup fails with `InvalidOperationLeaseConfiguration`). See [shared operations](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md).
- 77493c8: An open email-code page now checks that its authorization request is alive and offers "Start over" (returns to the client `redirect_uri` with `error=access_denied`) when it expires. New routes: `GET /auth/ping` and `POST /auth/abort`. No configuration or migration; previous-release nodes can serve alongside.
- 781e8b7: Adds host drain and retention release for global administrators: `node scripts/pds-registry.mjs` commands `drain-start`, `drain-status`, `drain-cancel`, `release-retention` and `retirement-status`, plus routes under `/admin/pds-registry/hosts/:hostId/`. The schema gained tables, so disposable databases are recreated.

  - `drain-start` sets the host `draining` and then moves its active accounts to the named destination automatically. `drain-cancel` is forward-only: started moves finish and nothing moves back. `lifecycle enable` is refused while a run is active.
  - `release-retention` is one-way. It needs a `draining` or `disabled` host with nothing placed or in flight, and acknowledgement that moved accounts cannot return, you own retained PDS data and backups, and Spaces data was not carried. Afterwards the host cannot be enabled again, only retired.
  - `retire` now answers `PdsRetirementBlocked` (409) while the host still has accounts, unfinished work or retained items; `show.retirement` lists them.
  - Neither `release-retention` nor `retire` sends anything to a PDS or erases data: retained copies and backups remain the operator's responsibility.

- 049b65c: Changing the CA bundle (`PDS_REGISTRY_CA`, `PDS_REGISTRY_CA_FILE`) now needs only a restart of every node, not a policy transition. This release changes every associated host's policy fingerprint once, so it needs a coordinated cutover; see [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes). Replace all nodes together, then transition and check every host and reauthorize the associated ones ([Reauthorize after a verifier policy change](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#reauthorize-after-a-verifier-policy-change)). Until then, upgraded nodes refuse checks, health sampling and outbound calls for every host, and hosts unsampled for 45 seconds open a monitoring-stale incident.

- a7ca3bb: Add protected PDS registry staging and outbound checks through `/admin/pds-registry` and `scripts/pds-registry.mjs`. On every node, set `PDS_REGISTRY_KEYRING_FILE` and, for outbound checks, `PDS_REGISTRY_TARGETS_FILE` and `PDS_REGISTRY_CA_FILE`, and keep every key that stored credentials reference. Nodes sample host health using `PDS_HEALTH_INTERVAL_MS` and `PDS_HEALTH_TIMEOUT_MS`; set `PDS_HEALTH_CONTACTS_FILE` for incident email. A fresh authority is administration-only until an operator activates it. Handle changes, migrations and standalone signing-key reservations block associating or retiring any host until reference reconciliation (TECH-689) exists, so associate and enable every host before serving accounts. See [database configuration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#staging-a-pds-configuration).

- c1a2e67: Rename `BROWSER_CLIENT_METADATA_URL` to `PRIVATE_NETWORK_CLIENT_METADATA_URL` and the file key `browserClientMetadataUrl` to `privateNetworkClientMetadataUrl`; the old names are ignored. Keep the setting only if the client's metadata resolves to a private address, otherwise remove it. An invalid value now stops the node at startup.

- ad01528: Settled `departed` accounts can now return through the staged `#5831` incoming migration path. No migration is needed. Returned accounts that depart again are held for operator reconciliation. See [Data model and custody](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) and [PDS registry operations](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#inspect-retirement-blockers-and-reference-reconciliation).

- 8acd613: `GET /_ready` now returns an `instance` object (`instanceId`, `deploymentMode`, `hostname`, and `platform` from `RAILWAY_REPLICA_ID` and `RAILWAY_DEPLOYMENT_ID` when set). It now also exists before activation, and in both phases it requires `ADMIN_PASSWORD` as Basic credentials for user `admin` (bare 401 otherwise; 429 after 60 rejected credentials per client address in 15 minutes). The `entryway.started` and `entryway.stopped` log lines gain deployment fields.

- 313c9aa: Entryway now settles cooperative departures that keep a user recovery key, and user-key-signed departures, on single-host registered accounts. Moves signed by the operator offline key or an unrecorded managed hot key stay held; list retired post-genesis hot keys in `HISTORICAL_PLC_ROTATION_KEY_DIDS` (offline keys in `HISTORICAL_PLC_RECOVERY_KEY_DIDS`). Database migration: adds `custody_kind` and `signer_key` to `account_departures` on SQLite and PostgreSQL. See [Departure settlement and hold behavior](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented).

- c1538ce: The supported reference PDS is now `@atproto/pds` 0.6.0 (AiaB v0.8). Upgrading an existing PDS data directory to 0.6.0 is a one-way migration: back up the data directory first and do not plan to roll back. Spaces behind Entryway is not yet supported on 0.6.0.

- 2f778a6: Once the registry is serving, ordinary sign-in, OAuth, session, invite and mail records no longer block associating or retiring a host. Completed password, email, handle and status changes, account deletions, and refused or abandoned moves no longer block **retiring** a host they touched, but **associating** that host is still refused as referenced. A host with placed accounts, or one keeping a moved account's inactive copy, is still refused (`PdsRetirementBlocked` on retirement), as are hosts with unfinished moves, arrival claims, external imports, standalone signing-key reservations (completed ones until released) or unrecognized records. No schema change and no operator action is needed.

- 80e788d: An associated PDS host can now be changed without re-enrolling it. Run `node scripts/pds-registry.mjs stage-successor` (with `expectedRevision` and an explicit `stagedIncomingMigration`), apply the change on the PDS and restart it, run `check`, then `promote` (`POST /admin/pds-registry/hosts/:hostId/promote`) with `configurationApplied` and `restartedBeforeCheck` set to `true`; `withdraw` abandons a pending successor. The same flow rotates the outbound PDS admin password and inbound callback token.
  - Changing `stagedIncomingMigration` needs `"modeDeclared": true` on promote and is refused (`PdsModeChangeBlocked`, 409) while related work is unfinished.
  - Promotion strands in-progress work on the old revision until operator recovery; check `unfinished` in `show` first.
  - `revoke-callback` now permanently revokes the token on every revision that carries it; reusing a revoked token returns `OperationConflict` (409).
  - Adds `rewrap` (see the keyring rotation note). See [Changing an associated host](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#changing-an-associated-host).

- e908841: Registry keyring rotation is now an operator command. Add the new key to the keyring file on every node with `activeKeyId` set to it, keep the old key, and restart every node. Run `node scripts/pds-registry.mjs rewrap --url <entryway-origin> --auth-file <operator-secret-file> --active-key-id <new-key-id>` (`POST /admin/pds-registry/keyring/rewrap`); it is safe to repeat, and a non-zero `conflicts` count means run it again. Once `pds-registry status` lists only the new key in `referencedKeyIds`, remove the old key from every node and restart. An exact replay of an earlier stage request then fails with `PdsHostIdempotencyConflict` (`OperationConflict` over HTTP).

- c7116d3: Breaking: the PDS registry is now the only authority mode. Remove `AUTHORITY_MODE` and any `pds` list from the service configuration; startup refuses a configuration with a `pds` key. There is no conversion from a static host list: start from a fresh database. Stage, check, attest, associate and enable every PDS with `scripts/pds-registry.mjs` before serving accounts. Per-PDS admin passwords no longer authenticate administrator routes; use the global administrator password. See [database configuration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#registry-bootstrap-authority).

- ba73959: Operators using Resend can now log delivery events: enable **Resend Email Event Logs** at `/admin/clients`, or call `org.hypercerts.entryway.admin.setResendWebhook` with `{"enabled": true, "secret": "whsec_…"}`. This needs a configured registry keyring; no environment variable is added. Until enabled, `POST /webhooks/resend` answers `404`. Events are logged for the `MAIL_FROM` sender address; recipient addresses and subjects are never logged. The signing secret is stored encrypted in the new `resend_webhook_settings` table and counts in the keyring `referencedKeyIds`.

  This release adds a schema migration, so it is a coordinated cutover: nodes of the previous release stop serving once the first new node migrates the database. See [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes) and [Log Resend email events](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#log-resend-email-events-optional).

- a049c9d: Managed PDS transfers can return to an earlier retained host when its latest saved departure and inactive repository still match. A divergent retained baseline is refused; uncertain remote writes still need operator recovery.

- a28c0a7: The synthetic OAuth test client is hosted only when `ENTRYWAY_TEST_CLIENT` is exactly `1`. This is Atmosphere in a Box test machinery: never set it in a deployment. It is then hosted only for the origins of PDS hosts associated at startup.

- 261c10a: Entryway now starts from variables instead of a configuration file; a set variable overrides the same file key, and `SERVICE_CONFIG_PATH` is optional with no default path. Generate a consistent set with `node scripts/generate-secrets.mjs` (variables on stdout, PLC recovery private key on stderr; store that key offline and never set it on the service).
  - Required: `OAUTH_ISSUER_URL` (`https`; never change after the first account), `SERVICE_DID`, `OAUTH_CLIENT_URL`, `SERVICE_HANDLE_DOMAINS` (comma-separated), `PLC_DIRECTORY_URL`, `JWT_SIGNING_KEY_JWK`, `JWT_PUBLIC_KEY_HEX`, `PLC_ROTATION_KEY_HEX`, `PLC_ROTATION_KEY_DID`, `PLC_RECOVERY_KEY_DID`, `OAUTH_DPOP_SECRET`, `BETTER_AUTH_SECRET`, `ADMIN_PASSWORD` (also the CLI `--auth-file` content).
  - Optional: `INVITE_CODE_REQUIRED` (`true` or `false`, default `false`).
  - An invalid or missing required variable stops startup with `InvalidServiceConfiguration`; an empty `ADMIN_PASSWORD` stops it with `InvalidAdministratorConfiguration`.

- 48c9e6e: Emails shared by several accounts no longer produce `AccountSelectionRequired` (409) outside the post-OTP account chooser. Password login returns the ordinary invalid-credentials error, standard-client password reset sends no mail (sign in with the handle or DID), and signup returns `AccountExists`. Endpoints that identify an account by DID or handle now reject email addresses with `InvalidRequest` (400), and `com.atproto.identity.resolveHandle` resolves handles only.

- ee8d79c: Add an admin-configured sign-in code policy and an email typo suggestion. Set `otpLength` (4 to 12, default 8) and `otpCharset` (`numeric` or `alphanumeric`, default `numeric`) on `/admin/clients` or through `updateRuntimeSettings`; no restart or environment variables. The policy covers sign-in codes only (recovery and confirmation codes and XRPC email proof tokens stay eight digits), and codes already sent still verify. Codes shorter than 8 characters are weaker (5 attempts each).

- b7a4211: Staged incoming migration no longer calls `com.atproto.server.reserveSigningKey`; Entryway reads the key the destination installs, matching upstream ([atproto #5831](https://github.com/bluesky-social/atproto/pull/5831)). No schema migration; staged mode is test-profile only. An uncreated arrival that reserved a key under an earlier release keeps that key and completes only on a destination that honours it; on an upstream PDS with #5831 it needs operator recovery, as does one interrupted during the reservation. A lost creation response also needs operator recovery approval. See [staged mode](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/incoming-migration.md#staged-mode).

- 21be546: Change an associated PDS to staged mode, only if its build supports deactivated incoming account creation through Entryway, with a successor revision promoted with `modeDeclared: true`; see [Changing an associated host](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#changing-an-associated-host). Existing rotation keys are kept unless you pass a list to retire.

- c2fa525: Breaking (development contract): registration and shared signup/invitation emails must be valid strings (max 254 characters), and registration rejects undeclared fields. Pass only `email`, `handle`, `pdsId`, optional `recoveryKey` and optional `inviteCode`.

- 1b637da: Refresh the sign-in, account, consent and migration screens with the Certified presentation.
- d1da4a8: Add Admin UI management for whitelisted OAuth clients (`trusted_clients`) and runtime settings (`runtime_settings`), plus white-label branding for authentication and consent pages.

### Patch Changes

- 2a59ac8: Refused admin actions now state the cause. The "public trust variables" panels now print `PDS_ENTRYWAY_PLC_ROTATION_KEY`; a PDS configured with the previously shown `PDS_ENTRYWAY_PLC_ROTATION_KEY_K256_PUBLIC_KEY_DID` does not start, so rename the variable.

- 9af9f31: Claiming a prepared incoming arrival whose destination host changed now fails with `ArrivalDestinationChanged` (HTTP 409); prepare the arrival again.
- 0d4a5b1: Fix primary email changes in the account console so users can enter the codes sent to both addresses.
- 92bb3e1: Browser forms for managed migration, recovery-email enrollment, account deletion and backup recovery now keep the proof challenge selector separate from the code. XRPC proof tokens are unchanged.
- 85f97b2: Authorization schemes `Basic`, `Bearer` and `DPoP` are matched case-insensitively, like a stock PDS.
- 35bce0a: A malformed stored challenge hash now fails as `InvalidToken` instead of HTTP 500. No operator action.
- 6c302ad: `/.well-known/change-password` redirects to `/account/manage/password`. Route the path to Entryway at any front proxy that serves it.
- af84f7c: PostgreSQL: a backend that dies on a checked-out connection no longer raises an unhandled `error` event.
- ddb54e3: A custody mismatch on a retained-host migration returns and logs `CustodyConflict`.
- b69cd81: Reconciliation no longer permanently holds an in-flight cooperative departure; it returns `{ "status": "deferred", "reason": "source-pds-not-deactivated" }` for up to 15 minutes, then holds as before. See [Departure settlement and hold behavior](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented).

- 6f78655: Host drains are cheaper on large hosts. Behavior, configuration and schema are unchanged.

- b34deec: A graceful stop no longer runs to `SHUTDOWN_TIMEOUT_MS` and exits `1` when a proxy reuses a kept-alive connection.
- bd2ed05: A verified empty repository can complete an external transfer.
- 8349747: Registration reconciliation stays isolated when accounts share an email.
- 16c88d2: Handle updates complete when PLC publication is acknowledged but custody evidence is temporarily unavailable.
- 7ddf43c: Hosted handle domains work with or without a leading dot; lookalike suffixes are rejected.
- 1dbc3d4: Admin and account screens use the Hypercerts theme, served from `/hypercerts/`; dark mode is fixed.

- 30a8d2d: Images built with `--build-arg ENTRYWAY_REVISION=<40-hex commit>` report that commit as `fingerprint.application.revision`. Do not set `ENTRYWAY_REVISION` as a service variable. Nodes with and without it can serve together; their `fingerprint.digest` differs until all run the same image.

- b163997: Reconciliation resumes an accepted unpublished PLC handoff before destination creation. Uncertain writes still require operator isolation and drain approval.
- 594c203: Internal: destination creation receives the signed PLC move. No schema change or public route.

- 6f2951a: Incoming migration admission respects active DID transfer claims. Pending arrivals admitted before this change with no active claim require coordinated recovery before completion.
- b6a0e2c: Restarting the new release now finishes a schema upgrade interrupted before the schema identity advanced; startup creates a small table, `schema_identity_cutover`, and no schema migration is included. On SQLite, restart refuses while `PRAGMA foreign_key_check` reports violations; fix those rows first. A database interrupted by an earlier build still needs the backup, and the previous release cannot start on a migrated database; restore the backup to go back.
- 4022618: The landing page links to sign-in and account settings. No configuration change.
- e93ec1a: `com.atproto.server.revokeAppPassword` trims whitespace from the app password name. No operator action.
- 7ee658a: Verified email sign-in shows a repair-required page for an existing account without an identity binding, instead of offering signup.
- 0d182f7: Managed migration verifies the saved source snapshot against the original source repository key; a mismatch leaves the move pending for operator inspection.
- 94339be: Managed PDS moves and incoming transfers can no longer claim the same DID at once.
- badc965: PLC custody audit reads time out after 15 seconds and count as temporary outages. No configuration change.
- f13e7f2: PostgreSQL: a callback throwing an error with a cyclic `cause` chain now rolls back instead of hanging. No operator action.
- f151819: PostgreSQL shared authority and Better Auth transactions explicitly use `READ COMMITTED`. No operator action.
- 2642fda: Ordinary verified email changes keep existing browser sessions; DID-scoped OAuth and legacy credentials are still revoked.
- e93ec1a: `GET /admin/pds-registry/hosts/:hostId` no longer reports a stale `outbound.pending: true`. No operator action.
- 036aba1: `PdsModeChangeBlocked`, `PdsSuccessorIdentityChanged`, `PdsRegistryKeyringMismatch`, `PdsLifecycleIneligible`, `ArrivalDestinationChanged`, `AccountSelectionRequired` and `RequiredSignerUnavailable` are now returned in the response body instead of `RequestFailed`.
- e6237f3: Email changes, recovery and administrator repair reject a destination already claimed as another DID's primary email. Authorized migration and import can still preserve shared primary-email associations.
- 12e368b: A migration tool can now deactivate the old account on a managed PDS after the DID moves away. The former key is accepted for `deactivateAccount` only, only while the DID names a PDS outside every managed host, and only with the key of the PLC operation the move followed; such a request cannot set `deleteAfter`. If the source host is retired, dissociated or has no PLC endpoint, or the PLC directory is unreachable, the tool gets `401 InvalidToken` and the departure needs operator reconciliation. See [Departure settlement and hold behavior](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented).

- e37b9df: A PDS host with deleted accounts from registry signup or managed migration can be retired after `releasePdsRetention` covers `deletedAccounts`.
- 3b39d45: Fix false `401 InvalidToken` (`Replayed service credential`) for a `jti` containing a colon. Tokens the old instance already used can be reused once for up to 300 seconds after an in-place upgrade; on a multi-node rollout this lasts until old nodes are replaced.
- 3ad1d45: Shared-email sign-in stays tied to the selected account when a mailbox changes. Its guarantees apply once every serving node runs this version; complete the upgrade on all serving nodes.

- 2f34838: "Confirm it's you" shows the selected account's DID. No configuration change.
- 08dbf9d: A resent sign-in code invalidates earlier codes. No configuration change.
- 19d4297: A staged host nominated by a root URL such as `https://pds.example/` is identified by its origin (`https://pds.example`) as OAuth resource identifier and PLC service endpoint. Verify that the PDS publishes the origin as its `resource`.
- 15df074: Restore the automatic in-place Drizzle upgrade for pre-migration databases deployed on PR #88 through PR #101; PostgreSQL and SQLite upgrade without data loss instead of failing with `SchemaConflict`.

- 707a379: Managed PDS transfers verify the retained source is inactive before committing; failure leaves the transfer pending for operator reconciliation.
- 8600963: Browser clients calling XRPC routes directly or resolving handles through `/.well-known/atproto-did` need CORS headers Entryway does not send. Add them at a reverse proxy; see the [deployment guide](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md#browser-access-to-xrpc).

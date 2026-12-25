# PDS registry operations

Entryway manages Personal Data Server (PDS) hosts exclusively through its database-backed registry. This guide covers:

- Staging hosts and setting verifier policies.
- Associating empty-stock and existing-stock hosts, including account import.
- Authority activation and host health monitoring.
- Incident notifications and successor revisions.
- Draining and retirement.
- Registry keyring rotation.

For database backend configuration and schema details, see [Database configuration](database.md). For container setup, environment variables, and Railway deployment, see [Deploying Entryway](deployment.md).

## Registry authority model

Entryway stores every Personal Data Server (PDS) host in its database registry:

- **No static host list.** Startup rejects any configuration file containing a `pds` key (`StaticPdsConfigurationUnsupported`).
- **Two authority phases.** New databases start in `bootstrap` and switch to `registry-serving` once activated. Missing or unknown phase rows fail startup.
- **Bootstrap routes.** Before activation, Entryway serves these routes:
  - `/_health` and `/_readyz`.
  - `/admin`, including AT Protocol OAuth login.
  - `/xrpc/org.hypercerts.entryway.admin.*`.
  - The health notification worker.
- **Account and mail routes.** These routes start only after activation and a node restart.

### Administrator access and XRPC surface

Administrators manage the fleet through the web UI at `/admin` by signing in with an AT Protocol handle (OAuth 2.1). Entryway verifies access against the `admins` table. Members of an operator group sign in there as well, and manage the accounts on their PDSes only; see [Roles](#roles).

- **Who signs you in.** An account on a PDS of this Entryway signs in through Entryway, and an account anywhere else through its own PDS; see [Who can sign in to the console](#who-can-sign-in-to-the-console).
- **Initial seed (`ADMIN_SEED_DID`).** Entryway seeds `ADMIN_SEED_DID` (`adminSeedDid`) once on startup. Any admin can add or remove admins at `/admin/admins`, including the seed DID.
- **Last admin.** Entryway atomically refuses to remove the last admin.
- **Headless fallback (`ADMIN_PASSWORD`).** Automation scripts can call `/xrpc/org.hypercerts.entryway.admin.*` with HTTP Basic authentication (`admin:<ADMIN_PASSWORD>`).
- **Delegated admin keys.** A script or an admin tool that works with the accounts of one PDS needs no `ADMIN_PASSWORD`: create a [delegated admin key](#delegated-admin-keys) for it.
- **Credential limits.** `ADMIN_PASSWORD` never grants browser `/admin` access, and host callback credentials never grant admin access.
- **Deleting an account.** Use the form on the account's page, `deleteAccount` in the table below, or `com.atproto.admin.deleteAccount` at Entryway with the same Basic credentials or a [delegated key](#delegated-admin-keys) for that PDS; never delete it on the PDS. See [Account deletion by an operator](data-custody.md#account-deletion-by-an-operator).
- **Audit records of account actions.** Every takedown, deactivation, reactivation, session revocation, move, cancelled move, deletion, email change, handle change, password set and mail by an administrator leaves a record, and so does a recovery authorized on the account's page or with `authorizeAccountRecovery`. `POST /_operations/recovery` leaves none; its authorization stays with the attempt. See [Observe](deployment.md#observe).

The following table maps each admin area to its web page and XRPC endpoints under `/xrpc/org.hypercerts.entryway.admin.*`:

| Area | Web page | XRPC endpoints |
| --- | --- | --- |
| Authority and keyring | `/admin/authority` | `getAuthorityPhase`, `activateAuthority`, `getPublicTrust`, `getKeyringStatus`, `rewrapKeyring` |
| PDS fleet and staging | `/admin`, `/admin/pds/new` | `listPdsHosts`, `getPdsHost`, `stagePdsHost` |
| Onboarding and updates | `/admin/pds/<hostId>` | `checkPdsHost`, `attestPdsHost`, `associatePdsHost`, `promotePdsHost`, `withdrawPdsHost`, `reauthorizePdsHost` |
| Existing-stock account import | `/admin/pds/<hostId>` | `getPdsImport`, `startPdsImport`, `importPdsAccountBatch`, `completePdsImport`, `cancelPdsImport` |
| PLC key rotation | `/admin/pds/<hostId>` | `getPdsKeyRotation`, `setPdsRotationKey`, `discardPdsRotationKey` |
| Policy and credentials | `/admin/pds/<hostId>` | `getPdsPolicy`, `transitionPdsPolicy`, `revokePdsCallback` |
| Lifecycle, drain, and retirement | `/admin/pds/<hostId>` | `transitionPdsLifecycle`, `getPdsDrain`, `startPdsDrain`, `cancelPdsDrain`, `getPdsRetirement`, `releasePdsRetention` |
| Accounts | `/admin/accounts`, `/admin/accounts/<did>` | `listAccounts`, `getAccount`, `setAccountTakedown`, `updateAccountEmail`, `updateAccountPassword` (no page), `sendAccountEmail`, `setAccountStatus`, `revokeAccountSessions`, `moveAccount`, `getAccountMove`, `cancelAccountMove`, `deleteAccount`, `authorizeAccountRecovery` |
| Invites | `/admin/invites` | `createInviteCodes`, `listInviteCodes`, `disableInviteCodes` |
| Delegated admin keys | `/admin/pds/<hostId>` | `createAdminKey`, `listAdminKeys`, `revokeAdminKey`, `getAdminKeyService` |
| Administrators | `/admin/admins` | `listAdmins`, `addAdmin`, `removeAdmin`, `resolveHandle` |
| Operator groups | `/admin/operators`, `/admin/operators/<groupId>` | `listOperatorGroups`, `getOperatorGroup`, `createOperatorGroup`, `updateOperatorGroup`, `deleteOperatorGroup`, `addOperatorGroupMember`, `removeOperatorGroupMember`, `grantOperatorGroupPds`, `revokeOperatorGroupPds` |
| Clients and settings | `/admin/clients` | `listTrustedClients`, `addTrustedClient`, `removeTrustedClient`, `getRuntimeSettings`, `updateRuntimeSettings`, `setResendWebhook` |

#### Roles

Entryway reads the role of a signed-in DID, and the PDSes it may see, from the database on every request:

- **Fleet administrator.** A DID in the `admins` table, or a script with `ADMIN_PASSWORD`. Every page and method above is open.
- **PDS operator.** A DID that is in at least one operator group with a PDS. A DID that is also an administrator is a fleet administrator.

An operator can do with the accounts of their PDSes what the administrator of a PDS without an Entryway can do:

| What | Web page | XRPC endpoints |
| --- | --- | --- |
| Read the status and health of their PDSes | `/admin`, `/admin/pds/<hostId>` | `listPdsHostStatuses`, `getPdsHostStatus` |
| Read the accounts on their PDSes | `/admin/accounts`, `/admin/accounts/<did>` | `listAccounts`, `getAccount`, `getAccountMove` |
| Take an account down, deactivate or reactivate it, end its sessions, change its email, send it mail, delete it | `/admin/accounts/<did>` | `setAccountTakedown`, `setAccountStatus`, `revokeAccountSessions`, `updateAccountEmail`, `sendAccountEmail`, `deleteAccount` |
| Set an account's password | none | `updateAccountPassword` |
| Move an account, or cancel a move that has not started, when they hold both PDSes | `/admin/accounts/<did>` | `moveAccount`, `cancelAccountMove` |
| Authorize the recovery of an uncertain request to one of their PDSes | `/admin/accounts/<did>` | `authorizeAccountRecovery` |
| Create, list and disable invite codes for one of their PDSes | `/admin/invites` | `createInviteCodes`, `listInviteCodes`, `disableInviteCodes` |
| Create, list and revoke [admin keys](#delegated-admin-keys) for one of their PDSes | `/admin/pds/<hostId>` | `createAdminKey`, `listAdminKeys`, `revokeAdminKey`, `getAdminKeyService` |

An operator can set an email address or a password and then sign in as the account, as the administrator of any PDS can. The [audit record](deployment.md#observe) names the operator.

Accounts with a role in the console are the exception. An operator cannot set the email address or the password of a fleet administrator or a PDS operator, because whoever signs in as such an account has its role, and cannot delete the account, because that takes its access to the console away. A member of an operator group counts as well, also while the group has no PDS, because granting one gives the role to every member at once. The rule includes other operators of the same PDSes and the operator's own account; for their own, they use the account settings like every user. The answer is `403` and says so, and the account's page shows the reason in place of the two forms. Everything else in the table works for these accounts too.

An operator can therefore take down or deactivate a fleet administrator's account on their PDS. The administrator can then no longer sign in through Entryway. Console sessions that are open stay open, for at most 12 hours. Every other fleet administrator, a script with `ADMIN_PASSWORD`, and every operator of that PDS can [reverse it](data-custody.md#account-takedown). Keep one administrator whose account is on no PDS of an operator, or `ADMIN_PASSWORD`, so that somebody can always reverse it and remove the operator.

These need a fleet administrator, because they reach beyond the operator's PDSes:

| What | Why |
| --- | --- |
| Move an account to or from a PDS the operator does not hold | It changes the accounts and the load of that PDS |
| Set the email address or the password of an account that has a role in the console, or delete it | Whoever signs in as the account has its role, which can reach other PDSes, and nobody can sign in as a deleted account |
| Create, list or disable an invite code for any PDS | It can place an account on every PDS |
| Stage, check, associate, drain, retire or re-key a PDS, or import its accounts | It changes the registry and the keys that all PDSes share |
| Administrators, operator groups, trusted clients, settings, the authority and its keys | They hold for every PDS |
| The `com.atproto.admin.*` methods at Entryway with `ADMIN_PASSWORD` | The password holds for every PDS. An operator calls them with a [delegated key](#delegated-admin-keys) |

**What an operator's change ends.** Ending sessions, a takedown, a deactivation, a new password, a new email address, a move and a deletion end what belongs to that account: its OAuth sessions and grants, remembered devices, password sessions, pending authorizations and codes, and where the action says so its passwords. They do not end the person's browser sign-in at Entryway, which proves a mailbox and not one account. A browser that keeps it has to sign in again to open the account, and a sign-in of the person that is not finished, also one to another account, has to start again. The same change by a fleet administrator ends the browser sign-in as well.

**When the right is checked.** Entryway reads the operator's PDSes and the account's PDS again in the transaction that makes the change. For a new email address, a new password and a deletion it also reads there whether the account has a role in the console. If the PDS was revoked, the account moved, it got a role, or the operator was made a fleet administrator since the request came in, the answer is `403` and nothing is changed. A new fleet administrator signs in again first. A change that was saved before is finished, also when the PDS follows later.

Everything else answers `403`, and so does a PDS or an account outside their PDSes. An account that does not exist gets the same answer as one on another PDS, so an operator cannot learn which DIDs Entryway knows. A search for either finds nothing. An operator can learn that an email address is in use at Entryway; see [Shared-email and non-enumeration rules](data-custody.md#shared-email-and-non-enumeration-rules).

On an account's page, a move names the operator's own PDSes only and calls the other one "another PDS". A move between two other PDSes is not shown. The number of browser sessions is not shown either, because every account of a sign-in identity shares them. An uncertain request that was not sent to a current address of one of their PDSes is left out, and the page says that one is not shown. A fleet administrator can read it.

An operator group binds the DIDs of its members to the PDSes granted to it. A DID can be in several groups, and a PDS can be granted to several. Deleting a group deletes its member list and its grants, and revokes the [admin keys](#delegated-admin-keys) made under it. It changes no account and no PDS. A grant to a PDS that is later retired stays until you revoke it.

Removing a member or revoking a PDS takes effect at the operator's next request. A DID that has no role left gets `403` once, which ends the session; after that it must sign in again, which is refused. An administrator who is removed but is also an operator stays signed in as an operator.

**Before you give a DID a role in the console.** This applies when you add an administrator, and when you add a member to a group, also to one that has no PDS yet. Look in `security:events` for `admin-password-set` and `admin-email-change` with that DID as `did` ([audit records](deployment.md#observe)). Whoever set the password or the address may still hold the account, and would get the role with it. An operator can have done so while the DID had no role. If there is a record that you cannot explain, first go through the steps for an account below, or give the role to another DID.

- **Look again after you give the role.** From then on no operator and no admin key can make these changes, but one can have made them after you looked. If there is a new record, remove the role and go through the steps.
- **An imported account has no such record.** Its address, whether that is confirmed, and its password can come from the PDS, so whoever ran the PDS can have chosen them. Ask the person to confirm the address and to set a new password before you give the role; see [What whoever runs a PDS can do](data-custody.md#what-whoever-runs-a-pds-can-do).

**After you remove an operator.** The [admin keys](#delegated-admin-keys) that the operator made under that group are revoked at once. Nothing else that the operator made is undone: their invite codes still admit accounts, also the codes made with their keys, and a password or an address they set still opens the account. If you no longer trust the operator:

- Revoke the keys that others made and the operator can have seen or been given. The page of each PDS lists its keys. A key that a fleet administrator or another member made stays valid.
- Disable the codes that name their DID as creator on the **Invites** page. One request can make 1,000 codes with 1,000 uses each.
- Look in `security:events` for `admin-password-set` and `admin-email-change` with their DID as `actorDid` ([audit records](deployment.md#observe)). That includes what their keys did. If one of these accounts has got a role in the console since, remove the role first: the operator may be able to sign in with it. They can also have used it, so check the administrators, the operator groups, and their members and PDSes for entries that you cannot explain. Then, for each account, in this order:
  1. Take the account down before you check anything. That stops recovery through a backup email.
  2. Read the backup emails on the account's page. Only the user can remove one in account settings, so for each one that is not the user's, change the account's email to it. That removes it from the list.
  3. Change the email to the user's address. An address that another account has is refused; ask the user for a different one.
  4. Set a new password, reverse the takedown and give the user the password. The user confirms the address with it at `/recover/email`.
  5. Check the rotation keys of the DID in the PLC directory. Whoever received the account's mail can have had a key of their own added, and its holder can move the DID to another server. Entryway does not remove such a key. A change that was signed before can still be published until the DID document changes in another way, for example when the user changes the handle. Check again after that.
- Look for `admin-handle-change` with their DID as `actorDid` as well. The record holds the former handle in `previousHandle`. That handle was free as soon as the change was finished, so another account can have taken it and can be mistaken for the user: find its holder with the search on the **Accounts** page. To give it back, first change the handle of an account that took it, then [change the user's handle](#account-deletion-and-handle-changes). If that account was deleted or has departed, the handle stays reserved for it and cannot be given back this way.

A new role needs a new sign-in. Adding an administrator ends every console session of that DID. Adding a member, or granting a PDS to a group, ends the sessions of the DIDs that had no role until then.

#### Who can sign in to the console

Which server may sign a fleet administrator or a PDS operator in depends on where the account is:

| The account | Signs in through |
| --- | --- |
| On a PDS of this Entryway | Entryway only, and only while the account is active |
| Deleted here | Nobody. Give the role to another DID |
| Arriving here, or gone from here | Its own PDS. While its DID document names a PDS of this Entryway: nobody, until an arrival is finished |
| Unknown to Entryway | Its own PDS. While its DID document names a PDS of this Entryway: nobody, until the account is imported |

A PDS counts as one of this Entryway from its association to its retirement.

When another server is named for an account that only Entryway may sign in, the page says so with status `403`, nobody is signed in, and the log has a `request.failed` line with the code `AdminSignInElsewhere`. Look for one of these causes first:

- **The PDS does not name this Entryway.** Run the outbound check on the PDS's page. If it reports `metadata-mismatch`, have the PDS operator correct the `PDS_ENTRYWAY_*` settings and restart the PDS.
- **The account has moved to a server elsewhere, and Entryway has not recorded that.** Run `org.hypercerts.entryway.admin.reconcile` with its `did`. If the account then has a departure hold, give the role to another DID: no tool clears a hold yet.
- **The account was deleted here.** Give the role to another DID.

If none of them applies, ask whoever runs the PDS why it names another server.

Before the authority is activated, Entryway signs nobody in. An account on a PDS that already has the `PDS_ENTRYWAY_*` settings therefore cannot sign in to the console until then. Use an account elsewhere, or a script with `ADMIN_PASSWORD`.

A console session lasts at most 12 hours and does not depend on where the account goes meanwhile. To end the sessions of a DID at once, take away every role it has: remove it as an administrator and from every operator group. An administrator who is also a PDS operator and is only removed as an administrator stays signed in as an operator. Giving a role again does not bring ended sessions back. Entryway refuses to remove the last administrator, so with only one, add another DID first. If nobody else can sign in to add the removed DID again, use `addAdmin` with `ADMIN_PASSWORD`.

### Delegated admin keys

A delegated admin key lets a script or a stock admin tool work with the accounts of **one PDS**, without `ADMIN_PASSWORD` and without a browser session.

**Create a key.** Open the page of the PDS (`/admin/pds/<hostId>`), go to **Admin keys**, and enter a label, what the key can do and the day it expires. A fleet administrator can do this for every associated PDS that is not retired, an operator for each of their PDSes. A PDS can have 100 keys that are neither revoked nor expired; creating one more answers `409`. The page shows the key once, in the answer to the form. Entryway stores only a digest and cannot show the key again. If the page says that a key was created but could not be shown, revoke that key and create another one.

A script creates a key with `createAdminKey`; the key is in `secret`. `expiresAt` is in milliseconds, here 30 days from now:

```sh
expires_at=$(( ($(date +%s) + 30 * 86400) * 1000 ))
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  -d "{\"hostId\":\"pds1\",\"label\":\"Moderation tool\",\"preset\":\"moderation\",\"expiresAt\":$expires_at}" \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.createAdminKey
```

- **Format.** `ewk1.<id>.<secret>`, unless the key is made [for a `did:key`](#keys-for-a-didkey-ucan). The `id` is public: lists, audit records and log lines name the key by it. The whole text is the credential.
- **Expiry.** Required, and at most 366 days ahead.
- **Capabilities.** Choose a `preset`, or give `capabilities` as a list of commands. A command covers those below it.

**Every preset grows.** A key also covers the methods that a later release puts below its commands, without a change to the key:

| Preset | Commands | Methods now | Later releases add |
| --- | --- | --- | --- |
| `read` | `/atproto/admin/read` | `com.atproto.admin.getSubjectStatus` for accounts, records and blobs, `getAccountInfo`, `getAccountInfos` and `searchAccounts`, and the fifteen methods under [Read repositories](#read-repositories) | None known yet |
| `moderation` | `/atproto/admin/moderation`, `/atproto/admin/read/get-subject-status` | `com.atproto.admin.updateSubjectStatus` (takedown of accounts, records and blobs, and deactivation of accounts), `com.atproto.admin.getSubjectStatus` | None known yet |
| `account-write` | `/atproto/admin/account/write` | `com.atproto.admin.updateAccountEmail`, `updateAccountPassword`, `updateAccountHandle`, `sendEmail` and `deleteAccount`, and `org.hypercerts.entryway.admin.revokeAccountSessions` | None known yet |
| `invite` | `/atproto/admin/invite` | `com.atproto.server.createInviteCode` and `createInviteCodes`, whose codes are bound to the key's PDS, and `com.atproto.admin.getInviteCodes`, `disableInviteCodes`, `disableAccountInvites` and `enableAccountInvites` | None known yet |
| `full` | `/atproto/admin` | All of these | All of these, and every other method that a later release opens to keys |

**`read` covers the full contents of the PDS.** That is the whole repository, every blob and the contents of every Space of each account on the PDS, also of accounts that are taken down or deactivated, and also what is not public. `full` includes it. Give such a key only to someone whom you would let read the storage of the PDS. For a key that reads accounts and no content, give the commands `/atproto/admin/read/get-subject-status`, `/atproto/admin/read/get-account-info`, `/atproto/admin/read/get-account-infos` and `/atproto/admin/read/search-accounts` in `capabilities`.

For a key that gets no further method, tick single methods in the form, at most 20, or give the whole command of each method in `capabilities`. It is the command in the table and the name of the method in small letters with hyphens, for example `/atproto/admin/account/write/send-email` or `/atproto/admin/read/get-subject-status`. The methods under [Read repositories](#read-repositories) have `sync` or `space` before their name: `/atproto/admin/read/sync/get-repo`, or `/atproto/admin/read/space` for all that read Spaces. A method itself can still learn more, as the two status methods did with records and blobs.

**Use a key.** Point the tool at **Entryway's URL, not the PDS's**, with the user name `admin` and the key as the password. The PDS does not know the key and answers `401`.

```sh
curl -fsS -u "admin:$ENTRYWAY_ADMIN_KEY" \
  "https://entryway.example.org/xrpc/com.atproto.admin.getSubjectStatus?did=did:plc:..."
```

| Answer | Meaning |
| --- | --- |
| `401 AuthRequired` | The key is wrong, unknown, expired or revoked. The answer does not say which |
| `403 Forbidden` | The key does not allow the method, or the account, also that of a record, a blob or a repository, is not on the key's PDS. An account that does not exist gets the same answer. Or the account has a role in the console and the key may not make this change to it, which the message says. A method that lists, searches or disables several things leaves out what is not of the key's PDS and does not say so |
| `429 RateLimitExceeded` | A limit below is reached. Or within 15 minutes, 60 requests from this client address were refused with `401` because of their key, or with `429` because of the [600 requests a minute](#delegated-admin-keys) of a PDS. Each process counts for itself, and only the refused requests; one with a UCAN grant for another signing key of Entryway, sent without gzip, is not counted. Until the time in `Retry-After` has passed, it refuses every key from the address, valid ones as well. `ADMIN_PASSWORD` is not affected |

**Name accounts by their DID.** A field that is a DID in the lexicon of the method takes no handle, whoever asks: `400 InvalidRequest`. That includes `recipientDid` and `senderDid` of `sendEmail`, and `forAccount` of `createInviteCode`, which also takes `admin`. Only `updateAccountEmail` takes a handle, in `account`.

**Limits.** They count all keys of one PDS together, whoever made them, and each process counts for itself. One request too many gets `429 RateLimitExceeded` with `Retry-After`, and nothing is changed:

- **600 requests a minute** for one PDS, with any method that takes a key. A request above that also counts as one with a refused key: after 60 of them within 15 minutes, every key from the client address is refused, also a key for another PDS. So wait for `Retry-After` before you go on.
- **20 requests at the same time** that call the PDS: account details, the status of a record or a blob, takedowns, deactivation, handle changes and deletion. A request keeps its place until the PDS has answered, also when the client has gone.

[Reading repositories](#read-repositories) has limits of its own as well, and so have [invite codes](#invite-codes): 10,000 unused ones for one PDS. `ADMIN_PASSWORD` is not limited, apart from those of the repository reads.

**Read accounts.** `getAccountInfo`, `getAccountInfos` (up to 100 `dids`) and `searchAccounts` answer from Entryway's data and from the PDS of each account:

- **`email`, `handle` and the invite fields** are Entryway's. The PDS holds no address of an account that was created behind Entryway.
- **`emailConfirmed`** is added to the stock fields and says whether the address is confirmed. `emailConfirmedAt` is present only when it is. Entryway does not keep the time, so it is the PDS's when the PDS has the same address, and otherwise the same as `indexedAt`.
- **`indexedAt` and `deactivatedAt`** are the PDS's. An account that the PDS does not have is left out, and so is one that is not set up yet, has departed or is deleted. `getAccountInfo` answers `400 NotFound` for it.
- **`invites` and `invitedBy`** name for a key only codes that are bound to its PDS. Other codes of the account can still admit accounts to other PDSes.
- **`searchAccounts`** takes in `email` the start of an address, such as `alice@example`. A whole address also finds every longer one that starts with it: `alice@example.co` finds `alice@example.com`, so compare the `email` of each account in the answer. Without `email` it lists all accounts. Follow `cursor` until it is missing: a page can hold fewer accounts than `limit`, also none. The address travels in the URL, so a proxy in front of Entryway that logs request URLs records it.
- **A PDS that cannot be read** fails the whole request, with `503 UpstreamUnavailable` or, when the PDS refuses or its answer is not valid, `502 AccountUnavailable`. With `ADMIN_PASSWORD` one request can need several PDSes, and one of them is enough to fail it.

**Take down records and blobs.** `updateSubjectStatus` and `getSubjectStatus` take the stock subjects. Name a record by its `at://` URI with the DID of the account, not the handle, and a blob by `did` and `cid`:

```sh
curl -fsS -u "admin:$ENTRYWAY_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"subject":{"$type":"com.atproto.repo.strongRef","uri":"at://did:plc:.../app.bsky.feed.post/3k...","cid":"bafy..."},"takedown":{"applied":true,"ref":"case-1"}}' \
  https://entryway.example.org/xrpc/com.atproto.admin.updateSubjectStatus
```

Send `"applied":false` to restore it. The subject of a blob is `{"$type":"com.atproto.admin.defs#repoBlobRef","did":"did:plc:...","cid":"bafk..."}`. The status is read with `uri`, or with `did` and `blob`. The PDS keeps these takedowns, and a [move](#move-one-account-to-another-host) does not carry them. What each answer means is in [Takedown of a record or a blob](data-custody.md#takedown-of-a-record-or-a-blob).

What a key changes counts as a change by an operator: it leaves the person's browser sign-in, and it cannot change the takedown of an account while a move takes the account to another PDS. While a move is unfinished nobody can take down a blob of the account through Entryway: it answers `409 MigrationPending`. Entryway checks the key, the account's PDS and, for a new address, a new password and a deletion, whether the account has a role in the console again in the transaction that makes the change.

#### Read repositories

Entryway passes these reads on to the PDS of the account, with `ADMIN_PASSWORD` for every PDS or with a key that allows `read` for its own. They work for every account that is on a PDS, also one that is taken down or deactivated:

- **`com.atproto.sync`**, with the account in `did`: `getRepo`, `getBlob`, `getBlocks`, `getLatestCommit`, `getRecord`, `listBlobs`, and the deprecated `getCheckout` and `getHead`.
- **`com.atproto.space`**, with the account in `repo`: `getRepo`, `getBlob`, `getLatestCommit`, `getRecord`, `listBlobs`, `listRecords` and `listRepoOps`.

```sh
curl -fsS -u "admin:$ENTRYWAY_ADMIN_KEY" -o repo.car \
  "https://entryway.example.org/xrpc/com.atproto.sync.getRepo?did=did:plc:..."
```

These are all the reads that the stock PDS opens to its admin password, besides those of `com.atproto.admin`. Anyone else reads public content from the PDS itself; Entryway answers `401` without a credential.

- **Whole or cut off.** When something goes wrong after the answer has begun, Entryway closes the connection. Check that the transfer was complete; `curl` then ends with a non-zero exit code.
- **Size.** At most 256 MiB for one answer, or [`migrationMaxBytes`](#what-can-be-moved) when it is set. `HEAD` gives the size in `Content-Length` when the PDS names it, and no content.
- **Time.** Entryway gives up after 30 seconds in which the PDS sends nothing or the client takes nothing, and after 10 minutes in any case. No setting changes that, so a slow connection can end before a large answer does, also below the limit on its size.
- **Rate.** 60 reads a minute for each key, and for each client address with `ADMIN_PASSWORD`. Each process counts for itself. More get `429 RateLimitExceeded`.
- **Open at the same time.** At most 10 reads of one PDS in each process, whoever makes them. One more gets `429 RateLimitExceeded`; try again when one has ended.
- **Taken-down blobs.** The PDS hands out a blob that is itself taken down to nobody. A record that is taken down is still in the repository.
- **Blobs in external storage.** A PDS with `PDS_BLOBSTORE_S3_PRESIGNED_DOWNLOADS` answers `com.atproto.sync.getBlob` with a redirect to its storage. Entryway follows none and answers `502 AccountUnavailable`.
- **Signed answers.** Entryway does not forward `Accept-Signature`, so commits and records of a Space come without a MAC.

| Answer | Meaning |
| --- | --- |
| `400 RepoNotFound` | The account does not exist, is deleted, has departed or is not set up yet; a key learns this of its own PDS only. Or the PDS has no such repository, for a Space also when the account wrote nothing in it |
| `400` with another name of the method's lexicon, such as `BlobNotFound` | The PDS answered with that name |
| `400 InvalidRequest` | A parameter is missing, repeated or not valid, or the PDS refused the request without a name of the lexicon, for example because it does not have the content |
| `429 RateLimitExceeded` | Too many reads at Entryway in a minute or open at the same time, or [too many requests](#delegated-admin-keys) with the keys of the PDS, or the PDS answered `429`. `Retry-After`, when it is there, says when to try again; the time that a PDS names is passed on, up to one hour |
| `409 AccountUnavailable` | Entryway cannot use its saved connection to the PDS of the account |
| `502 AccountUnavailable` | The PDS gave an answer that cannot be passed on, such as a redirect, compressed content, or one that does not say where it ends, so that a broken connection would look like the end |
| `503 UpstreamUnavailable` | The PDS cannot be reached or failed |
| `503 ServiceUnavailable` | Entryway is stopping |

The [log line of each read](deployment.md#observe) names who read. What the answer holds, and what a browser is told about it, is in [Repository reads by an administrator](data-custody.md#repository-reads-by-an-administrator).

#### Keys for a `did:key` (UCAN)

A tool that can sign needs no secret. Name its public key as the **Delegate key** in the form, or in `audienceDid` of `createAdminKey`, and Entryway signs a grant to it: a [UCAN 1.0](https://github.com/ucan-wg/spec) root Delegation. The holder signs each request, and can give other keys less than it has without asking Entryway. This needs [`ADMIN_UCAN_SIGNING_KEY`](deployment.md#service-settings); without it `createAdminKey` answers `409 ConfigurationRequired`, and the form has no such field.

- **What you get.** `createAdminKey` answers with `keys` and `delegations`. A Delegation has one command, so a preset or a list with several commands makes several keys, each with its own Delegation and each revoked on its own. Each counts towards the 100 keys of the PDS. `delegations` is shown once and is not stored. It is no secret, but it names the PDS and the operator group.
- **What it can do.** The same as a key with a secret and the same commands, under the same rules, with the same answers, limits and records. `keyId` in records and log lines is the CID of the root Delegation in base32 (`bafyrei…`), also for a request of somebody whom the holder delegated to.
- **What the holder needs to know.** `getAdminKeyService` answers with `did`, the subject (`sub`) of every token, and `commands`, the command of each method.

**Send a request.** Put `Authorization: Bearer <container>` on it, with a [UCAN Container](https://github.com/ucan-wg/container) (`ctn-v1`) of one Invocation and exactly the Delegations that it names. After `Bearer` comes `C` and base64url without padding, or `B` and base64 with padding, or `P` or `O` for the same with gzip. The Invocation (`ucan/inv@1.0.0`) has:

| Field | Value |
| --- | --- |
| `iss` | The `did:key` that signs it: the `aud` of the last Delegation |
| `sub` | `did` of `getAdminKeyService`. Leave out `aud` |
| `cmd` | The whole command of the method, such as `/atproto/admin/read/get-account-info` |
| `args` | `{"uri":"entryway:pds:<hostId>","input":…}` and nothing else |
| `prf` | The CIDs of the Delegations, from the root on |
| `nonce` | At least 12 random bytes |
| `exp` | At most 300 seconds ahead. `iat` is optional |

- **`input`** repeats the request. For a `POST` it is the JSON body, and `{}` without one; the URL has no query then. For a `GET` it is a map of the query parameters as text. `dids` and `cids` can be repeated and are a list then; any other parameter is there once, and none is empty.
- **Only what the method uses.** With a grant, the input holds no field that the method does not act on, at any level: otherwise a policy could hold for a field that changes nothing. So a request is refused with a field that is not in the lexicon, with `comment` in `sendEmail`, with `ref` in `takedown` unless `applied` is `true`, with `ref` in `deactivated`, with `recordUri` in the subject of a blob, and with `uri` next to `did` or `blob` in `getSubjectStatus`. A key with a secret can send them, and as in the stock PDS they have no effect. The one exception is `senderDid` in `sendEmail`: it must be there and has no effect, so a statement about it limits nothing.
- **Accounts by DID.** With a grant, the input names every account by its DID. A handle in `account` of `updateAccountEmail`, or anything but a DID in `accounts` of `disableInviteCodes`, is refused with `403`: a policy compares text, and one that forbids a DID with `!=` would let the handle pass. With a key with a secret and with `ADMIN_PASSWORD`, `updateAccountEmail` takes a handle as well.
- **Once.** Entryway accepts an Invocation once, on all nodes together. It is used up also when the change that it asks for is refused or fails, so sign a new one for each try.

**Exact format.** Entryway takes Delegation 1.0.0, Invocation 1.0.0, Container 0.1.0 and Varsig 1, in one spelling of each:

- **Token.** The list `[signature, {"h": header, "<tag>": payload}]` in canonical DAG-CBOR. The tag is `ucan/dlg@1.0.0` or `ucan/inv@1.0.0`, and the signature is over the encoded map.
- **Signature.** 64 bytes, by a `did:key` of one of three types. For P-256 and secp256k1 it is `r` and `s`, with a low `s`. `header` is the Varsig header of the type:

  | Key | Header in hexadecimal |
  | --- | --- |
  | Ed25519 | `3401ed01ed011371` |
  | secp256k1 | `3401ec01e7011271` |
  | P-256 | `3401ec0180241271` |

- **Container.** The map `{"ctn-v1": [token, …]}` in canonical DAG-CBOR and nothing else. The tokens are byte strings in ascending order, and none is there twice.
- **Text of the container.** Base64 in the exact spelling that an encoder writes. After gzip is undone, at most 64 KiB.
- **Root Delegation.** `iss` and `sub` are Entryway's DID, `aud` is the delegate key, `cmd` is one command, and `pol` fixes `.uri` to the PDS. `exp` is the expiry of the key in whole seconds. For a key of an operator, `meta.group` is the id of the operator group.
- **Clocks.** Entryway allows 60 seconds between its clock and that of the signer. An Invocation gets none after its `exp`.

**Delegate less.** The holder signs a Delegation (`ucan/dlg@1.0.0`) from its key to another one, with the same `sub`, and passes it on with the root. `cmd` is that of the link before it or one below it. `exp` is required, and `nbf` is optional. `pol` is a list of statements about `args`, and those of all links must hold. A statement about `.input` is about the fields of one method, and each method names them itself: the account is `did` in `getAccountInfo`, `dids` in `getAccountInfos`, `account` in `updateAccountEmail` and `repo` in `com.atproto.space.*`. So give such a Delegation the command of that one method, and make one for each. This is `cmd` and `pol` for the details of one account:

```json
{
  "cmd": "/atproto/admin/read/get-account-info",
  "pol": [["==", ".input.did", "did:plc:..."]]
}
```

A policy must cover every field that can name a target, or compare the whole `.input` with `==`: with a statement about `accounts` alone, `disableInviteCodes` still takes any `codes`.

Entryway takes the operators `==`, `!=`, `like`, `and`, `or` and `not`, and selectors made of field names, such as `.input.subject.did`. A name in a selector has only letters, digits and `_`, and does not start with a digit, so `.input.subject.$type` is refused. Say what is allowed with `==` and `like`, and not what is forbidden: a method can take the same account in another field, as `getSubjectStatus` does in `did` and in `uri`, or several in a list.

**Entryway refuses what it does not interpret**, where the specification allows more:

- Any other operator, selector, field, algorithm or DID method; `meta`, `cause` and `aud` in an Invocation; the command `/`; `null` for `sub` or `exp`; a `\` in a pattern that is not before `*`; Delegations in the container that the Invocation does not name.
- A container that is not canonical, is not sorted or holds a token twice; base64 in another spelling.
- A signed UCAN Revocation. Only Entryway's own [revocation](#end-a-key) ends a grant.
- A field in the input that the method does not use, and an account that is not named by its DID.
- A statement about a value that is not in the request, also under `not` and `!=`. The specification takes a missing value for `null` there.
- More than 5 Delegations, 64 statements in all of them, or 12 KiB for the whole container as it is sent. Node.js takes 16 KiB for all headers together and answers `431` above that. `args` repeats the body, so a long mail or a long list of codes does not fit: use a key with a secret for those.
- A body with a value that DAG-CBOR cannot repeat: a fraction, a whole number beyond 2^53 − 1, `-0`, a text with an unpaired surrogate or with a byte order mark at its start, and an object with the name `__proto__`, or with `/` and `bytes` that have the same value.

| Answer | Meaning |
| --- | --- |
| `401 AuthRequired` | A token is not valid, expired, used before or not for this request, or the grant is revoked, expired or not known. The answer does not say which; the [log](deployment.md#observe) does |
| `403 Forbidden` | The grant is good, but a link does not allow the method or the request, or the input has a field that the method does not use or names an account by its handle. Or as for a key with a secret |

#### End a key

Use **Revoke** on the page of the PDS, or `revokeAdminKey` with the `id`. For a key that was made for a `did:key`, the `id` is the CID of its root Delegation in base32 (`bafyrei…`), and revoking it ends everything that was delegated from it as well. Entryway cannot end a single further delegation, so holders should give those a short life. A fleet administrator can revoke every key, an operator every key of their PDSes, also one that somebody else made. The key is refused at its next request, and a revoked key cannot be used again. A key also ends, for good, with the right it was made under:

| Change | Keys that end |
| --- | --- |
| A PDS is revoked from an operator group | The keys for that PDS that were made under the group |
| A member is removed from an operator group | The keys that the member made under the group |
| An operator group is deleted | Every key made under the group |
| A fleet administrator is removed, also one who stays as an operator | The keys that they made as a fleet administrator |
| The PDS is retired | Every key for the PDS |

An operator who is made a fleet administrator signs in again before making or ending a key; a request that was under way is refused.

An operator's key belongs to one group. If the operator has the PDS through several, it is the one with the lowest id. A key that was made with `ADMIN_PASSWORD` names no person, so only revoking it, its expiry or the retirement of the PDS ends it. Changing `ADMIN_PASSWORD` does not.

**What stays when a key ends.** Everything that was done with it. If the key was leaked, revoke it first, then:

- **Accounts.** A password or an email address that was set with the key still opens the account, and takedowns, also of records and blobs, deactivations and deletions stay. Look in `security:events` for records with the `id` of the key as `keyId` ([audit records](deployment.md#observe)). For an account whose password or address was changed, follow the steps under [After you remove an operator](#roles). A changed handle stays too: for each `admin-handle-change`, the old handle in `previousHandle` was free at once and another account can have taken it; the same section says how to give it back.
- **Records and blobs.** Each `admin-content-takedown` with the `id` of the key as `keyId` names what was taken down or restored, and `applied` says which. Reverse the ones that you do not want.
- **Content.** What was read with a key cannot be called back. The [log lines](deployment.md#observe) `admin.read` and `admin.read_proxy` (for repositories) with the `keyId` say how many reads there were, of which kind and from which PDS, but not of which accounts.
- **Invite codes.** Codes that were made with the key still admit accounts. The **Invites** page and `listInviteCodes` name the key of each code, in `createdByKeyId`; everyone who may list the code sees it. Disable these codes on the page one by one, or all of them with this script, which needs `jq`. It prints `Finished` when it has read every page. Without that line, a request or `jq` failed and codes of the key can still be usable; run it again:

  ```sh
  (
    set -e
    key_id='<id of the key>' host_id=pds1 cursor=
    api=https://entryway.example.org/xrpc/org.hypercerts.entryway.admin
    while :; do
      page=$(curl -fsS -u "admin:$ADMIN_PASSWORD" -G "$api.listInviteCodes" \
        -d limit=500 -d "hostId=$host_id" -d "cursor=$cursor")
      codes=$(printf '%s' "$page" | jq -c --arg id "$key_id" \
        '{codes: [.codes[] | select(.createdByKeyId == $id and (.disabled | not)).code]}')
      if [ "$codes" != '{"codes":[]}' ]; then
        printf '%s' "$codes" | curl -fsS -u "admin:$ADMIN_PASSWORD" \
          -H "Content-Type: application/json" -d @- "$api.disableInviteCodes"
      fi
      cursor=$(printf '%s' "$page" | jq -r '.cursor // empty')
      [ -n "$cursor" ] || break
    done
    echo Finished
  )
  ```

  The accounts that already used a code stay. The list names them.

**What a key can never do.** It cannot set the email address or the password of an account that has a [role in the console](#roles), and cannot delete it: `403 Forbidden`. That holds for every key, also one that a fleet administrator or `ADMIN_PASSWORD` made, because whoever holds the key could sign in as the account. It can take such an account down, deactivate it, end its sessions, send it mail and change its handle. A key opens no page of `/admin`, and under `org.hypercerts.entryway.*` only `admin.revokeAccountSessions`, because the stock methods have none that ends the sessions of an account. So it cannot create or revoke keys, move an account or change the registry. It does not work for `/_operations/*`, `/_ready` or `/admin/pds-registry` either. It also cannot read a blob with `com.atproto.sync.getBlob` from a PDS that uses `PDS_BLOBSTORE_S3_PRESIGNED_DOWNLOADS`, which the administrator of that PDS can; neither can `ADMIN_PASSWORD`.

An operator sees all the keys of their PDSes, but who made or revoked one only when it was the operator.

## Stage a PDS configuration

Staging records a host's configuration and credentials without associating the host or enabling account placement. Inbound pairing remains unobserved (`inbound: "unproven"`).

Follow these host identity and URL rules when you prepare a stage request:

- **Service DID and URLs.** Supply a supported `did:plc` or `did:web` service DID and HTTPS `publicUrl` and `internalUrl` values. Unknown DID methods and encoded endpoint paths fail closed.
- **Stock PDS profile.** `publicUrl` must be an HTTPS origin with no path.
  - Entryway uses the canonical URL for transport and OAuth resources.
  - Entryway uses the origin without a trailing slash as the exact PLC service endpoint the reference PDS requires.
- **Endpoint identity.** A staged host nominated by a root URL is identified by its origin. A staged host nominated with a path keeps that exact URL.
- **Saved offers and operations.** Previously saved offers and signed operations keep their recorded endpoint.
- **Associated hosts.** Never restage an already associated host. Update it with a successor revision as described in [Change an associated host](#change-an-associated-host).

### Configure the registry keyring

Mount a protected JSON keyring file on every Entryway node and set `PDS_REGISTRY_KEYRING_FILE` to its path before you start the nodes. In the container image, you can set `PDS_REGISTRY_KEYRING` to the JSON contents instead; see [Deploying Entryway](deployment.md).

- **File protection.** The file must be a regular file, readable by the service, and unreadable and unwritable by group and others (`0600`). Symlinks pointing to a protected mount are supported.
- **Format.** Supply keys through your secret manager in this format:

  ```json
  {
    "activeKeyId": "key-2026",
    "keys": {
      "key-2026": "<base64-encoded-32-byte-key>"
    }
  }
  ```

> **Caution:** Retain every referenced encryption and request-replay key on every node, including after you change `activeKeyId`. Startup refuses to serve if any stored key reference is unavailable.

To retire an older key, see [Rotate the registry keyring](#rotate-the-registry-keyring).

### Stage and inspect the host

In the web admin UI, open `/admin/pds/new` and fill in the structured form fields. For headless automation, write a `0600` JSON request file:

```json
{
  "host": {
    "hostId": "pds-new",
    "serviceDid": "did:web:pds.example.org",
    "publicUrl": "https://pds.example.org",
    "internalUrl": "https://pds.internal.example.org",
    "order": 10,
    "stagedIncomingMigration": false
  },
  "credentials": {
    "outboundPassword": "<PDS-admin-password>",
    "inboundToken": "<32-random-bytes-as-unpadded-base64url>"
  },
  "expectedRevision": 0,
  "idempotencyKey": "<unique-request-id>"
}
```

Observe these rules when you populate the stage request:

- **Distinct secrets.** The global administrator password, existing host administrator credentials, `outboundPassword`, and `inboundToken` must all be distinct.
- **Inbound token.** Generate `inboundToken` as 32 random bytes encoded as unpadded base64url. Deliver it to the PDS operator through a protected channel.
- **New host.** Set `expectedRevision` to `0` for a new host.
- **Retries.** Retrying with the same `idempotencyKey` and identical input returns the original revision. Changing the input conflicts.
- **Another revision.** To stage another revision for an unassociated host, pass the current revision and a new `idempotencyKey`. Store these request IDs with your deployment records.
- **Capability flag.** Omitting `stagedIncomingMigration` defaults to `false`. Setting it to `true` is only an untrusted candidate claim and does not verify staged-migration support.
- **No authority granted.** Staged credentials grant no callback authority and no global administrator access.

To submit the stage request and inspect status from a script, call the XRPC endpoints with HTTP Basic authentication (`admin:<ADMIN_PASSWORD>`):

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data @/secure/stage.json \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.stagePdsHost
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getKeyringStatus
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.listPdsHosts
```

### Configure the outbound verifier policy

Before you run an outbound check, give every node a target allowlist and a certificate authority (CA) bundle. The following table lists the variables:

| Input | Variable | Container image variable |
| --- | --- | --- |
| Protected JSON target allowlist, mounted on every node | `PDS_REGISTRY_TARGETS_FILE` | `PDS_REGISTRY_TARGETS` |
| Explicit PEM CA bundle | `PDS_REGISTRY_CA_FILE` | `PDS_REGISTRY_CA` |

In the container image, the variables in the last column accept the document contents instead; see [Deploying Entryway](deployment.md).

- **Allowlist format.** Map each exact HTTPS origin to a nonempty ordered list of approved IP addresses:

  ```json
  {
    "https://pds.example.org": ["192.0.2.10"],
    "https://pds.internal.example.org": ["192.0.2.11"]
  }
  ```

- **Allowlist permissions.** Use the same `0600` regular-file protection as the keyring.
- **Strict transport verification.** Outbound checks follow these rules:
  - They dial the first approved IP address for each origin.
  - They verify the URL hostname against the TLS certificate using the explicit PEM CA bundle, not ambient system roots.
  - They reject HTTP redirects and never fall back to DNS.
- **Startup snapshot.** Each process loads a startup snapshot of its target allowlist and CA bytes. Edits take effect only after restart.
- **Linearization.** Immediately before dispatch, an outbound registry call authorizes the saved host revision against the database verifier-policy generation and consumed association evidence. That check is the linearization point: a later policy transition blocks new authorizations without cancelling an already-authorized request.
- **Fingerprint.** The host's target addresses and fixed verification settings form a fingerprint. The CA bundle does not.
- **Policy generations.** The first check initializes generation `1`.
- **Policy transitions.** Changing verifier policy, or restaging an unassociated host, requires an explicit transition. The transition invalidates pending and previous checks, even when the policy returns to an older fingerprint.
- **Successors.** A successor of an associated host is checked under the serving revision's policy without a transition.

To inspect the current database policy generation and a node's intended fingerprint, then commit a policy transition, open `/admin/pds/pds-new` or call the XRPC endpoints:

- **Admin interface.** **Verifier policy & inbound callback credentials** offers **Record verifier policy as generation 1** before a host's first check.
- **`authorized` field.** `getPdsPolicy` also returns `authorized`:
  - For an associated host, it states whether the serving revision is authorized under the stored policy generation.
  - For an unassociated host, it is `null`.

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsPolicy?hostId=pds-new"
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data '{"hostId":"pds-new","revision":1,"expectedGeneration":<current-generation>,"fingerprint":"<intended-fingerprint>"}' \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.transitionPdsPolicy
```

### Export trust settings and run the outbound check

Give the PDS operator Entryway's public trust settings, then check the exact staged revision:

1. Export the public trust settings from `/admin/authority` or `getPublicTrust`:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPublicTrust
   ```

2. Wait for the PDS operator to apply the settings and restart the PDS.
3. Check the staged revision from `/admin/pds/pds-new` or `checkPdsHost`:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data '{"hostId":"pds-new","expectedRevision":1}' \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.checkPdsHost
   ```

The staged revision binds a public manifest fingerprint to both endpoints, the trust settings, the capability claim, and the credential versions.

The outbound check performs these steps in order:

1. It verifies the service DID and OAuth protected-resource identifier and issuer at both `publicUrl` and `internalUrl`.
2. Only if both checks pass, it calls the stock PDS `com.atproto.admin.getAccountInfos` endpoint with the revision's stored outbound administrator password.

This authenticated Entryway-to-PDS read is the required check for an unchanged stock PDS. It neither sends nor proves receipt of a PDS-to-Entryway callback.

The check has these effects:

- **Receipt.** It records its direction, generation, receipt ID, manifest fingerprint, and verifier policy for that revision.
- **Result.** A failed check does not fail the HTTP request. The response carries the receipt.
- **Failure reasons.** Any `outbound.last.reason` other than `ok` names the failure: `target-not-allowed`, `network-error`, `unexpected-status`, `invalid-response`, `did-mismatch`, `metadata-mismatch`, `admin-rejected` or `unsupported-stock-endpoint`.
- **Expiry.** Receipts expire 10 minutes after the check starts.
- **Supersession.** Starting a new check immediately invalidates the previous result and supersedes any in-flight attempt, so a late response cannot overwrite it.

### Reauthorize after a verifier policy change

Reauthorize an already associated host in either case:

- You changed the verifier policy (`PDS_REGISTRY_TARGETS`) for the host.
- You installed a release that changes how the policy is computed.

First restart every Entryway node with the updated target allowlist or release. With several nodes, read [With several nodes](#with-several-nodes) first. Then follow the steps from the admin interface or through XRPC.

#### From the admin interface

The fleet overview at `/admin` lists every host whose policy needs attention. It marks each one **Verifier policy changed** or **Reauthorization required**.

The host's page opens with a **Verifier policy changed** card. It shows each step as done, next or waiting, and offers the form for the next one:

1. Select **Advance to generation N**. Health sampling resumes on its own.
2. Select **Run outbound check**. If the check fails, the receipt under **Outbound Verification** shows which probe failed.
3. Select **Reauthorize revision N under generation N**. The card disappears once the host is authorized.

The card adjusts the steps in two cases:

- **Pending successor.** The transition, the check and the reauthorization all refuse while a successor revision is staged, so the card first offers **Withdraw successor revision N**. Without a policy change, checking and promoting the successor also resolves it.
- **Retired host.** Entryway never places accounts on, calls, departs from or samples a retired host. Its policy needs no steps and the card does not appear.

`listPdsHosts` and `getPdsHost` report the same next step as `policyAction`: `resolve-successor`, `advance`, `check`, `reauthorize` or `null`.

#### Through XRPC

1. Run `getPdsPolicy` and `transitionPdsPolicy` to advance the host's verifier policy generation.
2. Run `checkPdsHost` against the serving revision to obtain a fresh passing receipt under the new policy generation.
3. Write a `0600` request file using the revision and policy generation from the receipt:

   ```json
   {
     "hostId": "pds-new",
     "revision": 1,
     "policyGeneration": 2,
     "receiptId": "<check-receipt-id>",
     "idempotencyKey": "<unique-key>"
   }
   ```

4. Submit the reauthorization through `reauthorizePdsHost`:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/reauthorize.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.reauthorizePdsHost
   ```

Reauthorization has these effects:

- **What it restores.** It restores outbound authorization for the existing revision while retaining its association, credentials, account targets, and lifecycle.
- **Placement.** New account placement also requires fresh passing health samples under the new policy.
- **Invalidated receipt.** If another policy transition invalidates the receipt before reauthorization, run a new `checkPdsHost` and use a new `idempotencyKey`.

#### With several nodes

Restart the nodes one at a time and compare `fingerprint.verifier.targetsDigest` and `caDigest` on every node (see [Compare what each node loaded](deployment.md#compare-what-each-node-loaded)). The next steps depend on what you change.

##### Add an origin for a new host

Adding an origin is not a policy change for existing hosts, because fingerprints are computed per host. Restart the nodes one at a time. Stage and check the new host only after every node reports the new `fingerprint.verifier.targetsDigest`.

##### Change an existing host's addresses

Changing an existing host's addresses is a cutover for that host:

1. Restart the nodes one at a time. A restarted node intends a new fingerprint, which has these effects on that node:
   - The policy status (`getPdsPolicy`) shows `intended` different from `current`.
   - The check (`checkPdsHost`) answers 409 `OperationConflict`.
   - The node stops sampling the host's health.

   Nodes not yet restarted keep working and keep sampling.
2. Do not run `transitionPdsPolicy` yet, even though a restarted node's admin pages already show the host as **Verifier policy changed** with the advance step next.

   A node that has not restarted refuses the new fingerprint with 409. After a transition, it would refuse the host until it restarts.
3. When every node has restarted, no node samples the host until the transition. Run the policy transition (`transitionPdsPolicy`), `checkPdsHost` and the reauthorization (`reauthorizePdsHost`) without delay.

   Any node can run each of them, through XRPC or from the host's **Verifier policy changed** card at `/admin/pds/<host>`. A host that is not sampled for 45 seconds opens a monitoring-stale incident.
4. Confirm that every node reports the same `fingerprint.verifier.digest`. Read the digest from each node's `/_ready`, repeating the request with `-si` until every instance ID in `x-entryway-instance` has answered:

   ```sh
   curl -si -u "admin:$ADMIN_PASSWORD" https://entryway.example.org/_ready
   ```

5. Call `getPdsHost` once. The policy and the host's health are shared state, so one answer covers every node.

The cutover is done when every node reports the same `fingerprint.verifier.digest`, and `getPdsHost` shows `policy.intended.fingerprint` equal to `policy.current.fingerprint`, `policy.authorized: true`, `health.state: "healthy"` and `health.fresh: true`.

##### Change the CA bundle

Changing the CA bundle is not a policy change. Restart every node (one at a time is fine).

Each node's `fingerprint.verifier.caDigest` shows which bundle it loaded. Nodes may differ briefly while you roll.

## Associate an empty stock PDS

Association records host membership in the registry after explicit operator attestation. Attestation alone grants no membership or callback authority, and association leaves account placement disabled.

1. Inspect the staged host at `/admin/pds/pds-new` or with `getPdsHost`. Verify its service DID, both endpoints, manifest fingerprint, outbound check results, and receipt expiry:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" \
     "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsHost?hostId=pds-new"
   ```

2. Confirm four facts with the PDS operator through your out-of-band relationship:
   - The host is empty.
   - The exact manifest fingerprint was applied.
   - The inbound credential version was applied.
   - The PDS was restarted before the outbound check ran.

   The outbound read does not prove any of the following:
   - Emptiness.
   - Physical equivalence of the public and internal endpoints.
   - Inbound credential use (`inbound: "unproven"` is expected).

   For details, see [Limits of the stock check](#limits-of-the-stock-check).

3. Prepare a `0600` JSON attestation file containing `hostId`, `revision`, `receiptId`, a unique `idempotencyKey`, and all four confirmations set to `true`:

   ```json
   {
     "hostId": "pds-new",
     "revision": 1,
     "receiptId": "<check-receipt-id>",
     "idempotencyKey": "<unique-key>",
     "emptyStock": true,
     "manifestApplied": true,
     "callbackCredentialApplied": true,
     "restartedBeforeCheck": true
   }
   ```

4. Record the attestation from `/admin/pds/pds-new` or with `attestPdsHost`:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/attest.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.attestPdsHost
   ```

5. Prepare a separate `0600` JSON association file with `hostId`, `revision`, the returned `attestationId`, and a unique `idempotencyKey`:

   ```json
   {
     "hostId": "pds-new",
     "revision": 1,
     "attestationId": "<attestation-id>",
     "idempotencyKey": "<unique-key>"
   }
   ```

6. Associate the host from `/admin/pds/pds-new` or with `associatePdsHost`. Then verify the result:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/associate.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.associatePdsHost
   curl -fsS -u "admin:$ADMIN_PASSWORD" \
     "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsHost?hostId=pds-new"
   ```

The association transaction verifies the current passing receipt for the exact host and revision. It rechecks the manifest, verifier policy, and expiry, and saves the association with placement disabled:

- **Rejected receipts.** Missing, failed, expired, superseded, or other-host receipts are rejected even with an operator attestation.
- **Phase checks.** In `bootstrap` phase, association requires no product records. In `registry-serving` phase, association checks retained host references (see [Inspect retirement blockers and reference reconciliation](#inspect-retirement-blockers-and-reference-reconciliation)).
- **Historical aliases.** Both phases reject conflicting historical aliases.
- **Retries.** Exact retries return their original result. Use a new `idempotencyKey` for any new request.
- **Serving.** Association does not enable account serving or placement.

## Onboard an existing stock PDS

An already-populated Bluesky reference PDS can join Entryway in place, without moving repositories or blobs to another host. Onboarding reuses staging, target allowlisting, and outbound verification, and adds two steps:

- An operator export manifest.
- A chunked, live-verified account import.

Entryway blocks authority activation and host placement until the import completes.

### Prerequisites and trust model

- **Pinned stock PDS contract.** The joining PDS runs the unmodified reference PDS build. It switches to Entryway delegation (`PDS_ENTRYWAY_*`) at cutover.
- **Schema cutover on multi-node PostgreSQL.** Existing-stock import adds new tables and columns, which advances `schema_identity`. Multi-node deployments must perform a [coordinated cutover](deployment.md#upgrade-several-nodes) before onboarding an existing host.

  The import uses these tables and columns:
  - `pds_host_imports`.
  - `pds_host_import_items`.
  - `pds_host_key_rotations`.
  - `pds_host_key_rotation_items`.
  - New columns on `pds_hosts`.

#### Email binding on import

- **Confirmed emails bind automatically.** Accounts with a non-null `emailConfirmedAt` on the PDS receive an `account_bindings` row on import for browser Email OTP login. This preserves shared-email multi-DID accounts in the account chooser without merging accounts.
- **Unconfirmed emails stay unbound by default.** Accounts with `emailConfirmedAt: null` are imported into `accounts` and `email_claims` without an `account_bindings` row when `trustUnconfirmedEmails` is `false` (the default).

Unbound unconfirmed accounts behave as follows:

- **Email OTP sign-in.** It denies those addresses (`409` "Account requires repair"), so an unverified address cannot hijack an account.
- **Users with an imported main password.** They set or confirm their address at `/recover/email` on Entryway, which the sign-in pages link to. Tell them before the cutover.
- **Apps.** Apps cannot change an unconfirmed email (`400 InvalidRequest`). They can still confirm the address on file with a mailed code.
- **Main password only.** The `/recover/email` page relies on the main password alone. A user who signed in to an app through a PDS they no longer trust should change their password in account settings.
- **Wrong email, no password.** A user whose imported email is wrong and who has no main password to sign in with needs an operator.
- **Changing the address.** Changing the address (not confirming the one on file) revokes the account's sessions and app passwords. The user signs in again afterwards.

Operators who have verified email ownership out of band may opt in with `trustUnconfirmedEmails: true` on `attestPdsHost`. Pass `--trust-unconfirmed-emails` to `scripts/import-pds-accounts.mjs` as well. Entryway then binds unconfirmed accounts immediately on import.

#### Password and app-password migration

Password migration is opt-in and depends on the export mode:

- **`--include-passwords`.** Exporting from a stopped PDS SQLite snapshot with this flag imports `atproto-scrypt-v1` main password hashes. Entryway transparently rehashes them to Better Auth scrypt on first `createSession`.
- **`--include-app-passwords`.** This flag imports `atproto-app-scrypt-v1` base32 app passwords. They carry the `com.atproto.appPass` or `com.atproto.appPassPrivileged` scope, appear in `listAppPasswords`, and are revocable with `revokeAppPassword`.
- **HTTP export (`--pds-url`).** It omits passwords and app passwords.

The export refuses an account in either of these cases:

- It has more than 50 app passwords.
- It has an app-password name Entryway cannot store: longer than 64 characters, containing control characters, or identical to another name after trimming.

To fix a refused account, remove the app password on the stock PDS and export again.

### Step-by-step runbook

1. **Export accounts from the stock PDS.** Choose an export mode:
   - **`--sqlite`.** Use it when you need password hashes.
     1. Stop the stock PDS cleanly so SQLite WAL state checkpoints completely.
     2. Copy `account.sqlite` together with any `account.sqlite-wal` and `account.sqlite-shm` beside it to a `0700` directory. Confirm the WAL and shared-memory files are absent after a clean stop.
     3. Run `scripts/export-pds-accounts.mjs` in `--sqlite` mode.
   - **`--pds-url`.** Use it over HTTP when you do not need password hashes. It also requires these inputs:
     - `--public-url`, the PDS's public origin rather than its internal address.
     - The PDS admin password in the environment variable named by `--admin-password-env` (`PDS_ADMIN_PASSWORD` by default).

   Over HTTP, the exporter reads takedowns from `com.atproto.sync.listRepos` (status `takendown`). The admin API does not expose `deleteAfter`, so prefer `--sqlite` when password hashes are needed.

   ```sh
   node scripts/export-pds-accounts.mjs \
     --sqlite /secure/account.sqlite \
     --service-did did:web:pds.example.org \
     --public-url https://pds.example.org \
     --out /secure/export.json \
     --include-passwords \
     --include-app-passwords
   ```

   Record `manifestDigest` and `summary.total` from stdout. The exporter writes `/secure/export.json` atomically with mode `0600`. It exports every account, whatever its state.

   If any account cannot be imported, the exporter writes nothing and lists those DIDs with the failing fields. An account cannot be imported when it has no usable DID, handle, email or timestamp, or no account information. Repair those accounts on the PDS and export again.

2. **Stage the PDS, apply Entryway trust settings, and run the outbound check.** Complete these actions in order:
   1. Stage the host with `stagePdsHost` and add its origins to `PDS_REGISTRY_TARGETS`.
   2. Export Entryway's public trust settings with `getPublicTrust`.
   3. Configure these variables on the PDS:
      - `PDS_ENTRYWAY_URL`.
      - `PDS_ENTRYWAY_DID`.
      - `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX`.
      - `PDS_ENTRYWAY_PLC_ROTATION_KEY`.
   4. Restart the PDS.
   5. Run `checkPdsHost` to obtain `receiptId`.

3. **Attest with `onboardingMode: "existing-stock"`.** Submit the attestation with `/admin/pds/<hostId>` or `attestPdsHost`. Match these values:
   - `exportDigest` is the export's `manifestDigest`.
   - `expectedAccountCount` is the export's `summary.total`.
   - `trustUnconfirmedEmails` is your chosen policy (`false` by default).

   ```json
   {
     "hostId": "pds-existing",
     "revision": 1,
     "receiptId": "<check-receipt-id>",
     "idempotencyKey": "<unique-key>",
     "onboardingMode": "existing-stock",
     "exportDigest": "<manifest-digest>",
     "expectedAccountCount": 4,
     "manifestApplied": true,
     "callbackCredentialApplied": true,
     "restartedBeforeCheck": true,
     "emptyStock": false,
     "trustUnconfirmedEmails": false
   }
   ```

4. **Associate the host.** Call `associatePdsHost`. Entryway saves the association with `onboardingMode: "existing-stock"`, `importState: "pending"`, and `lifecycle: "disabled"`.

   If the authority is still in `bootstrap`, `activateAuthority` fails closed with HTTP `409` (`AuthorityPhaseImportPending`). It keeps failing until every associated host's `importState` is `"complete"` (or `"none"`).

5. **Provide the PDS rotation key on the server, then name it.** Follow [Provide the PDS rotation key](#provide-the-pds-rotation-key) to prepare the key file and enter its reference. The timing rules are:
   - Do this after you associate the host and before you run the import, even while the registry is in `bootstrap`.
   - Until a key is stored, `completePdsImport` answers `409 PdsRotationKeyRequired`, and the import script stops with that error.
   - After you enter the reference, run the script again to resume the same session.
   - Once the reference is stored, [remove the key source](#remove-the-key-source) from every node that has it.

   Read rotation progress as described in [Track PLC key rotation](#track-plc-key-rotation).

6. **Dry-run and run the live account import.** Run `scripts/import-pds-accounts.mjs` first with `--dry-run`, then live without `--dry-run`. Include `--trust-unconfirmed-emails` if and only if the attestation set `trustUnconfirmedEmails: true`:

   ```sh
   node scripts/import-pds-accounts.mjs \
     --entryway-url https://entryway.example.org \
     --host-id pds-existing \
     --revision 1 \
     --file /secure/export.json \
     --admin-password-env ADMIN_PASSWORD \
     --dry-run

   node scripts/import-pds-accounts.mjs \
     --entryway-url https://entryway.example.org \
     --host-id pds-existing \
     --revision 1 \
     --file /secure/export.json \
     --admin-password-env ADMIN_PASSWORD
   ```

   The script works in three stages:
   1. It calls `startPdsImport`.
   2. It streams batches of up to 50 accounts (56 KiB payload limit) to `importPdsAccountBatch`. For every batch, Entryway:
      - Verifies the batch live against the PDS using `com.atproto.admin.getAccountInfos`.
      - Commits DID, email/handle claims, bindings, and legacy credentials atomically.
   3. It finishes with `completePdsImport` (omitted on `--dry-run`).

   You can manage the session at any time:
   - **Inspect.** Read session state and item counts with `getPdsImport`.
   - **Abort.** Abort an open session with `cancelPdsImport`. Cancelling does not release the host, so run the import again to completion before you enable placement or activate the authority.
   - **Re-run.** Re-running an import that already completed sends no batches and reports `alreadyCompleted: true`.

7. **Securely delete password-bearing exports.** Once the import completes, securely delete `/secure/export.json` and any copied `account.sqlite` snapshot, so exported password hashes do not linger on disk.

8. **Activate authority (if in `bootstrap`) and enable placement.** Complete these actions in order:
   1. Confirm `getPdsImport` shows `session.state: "completed"` and `getPdsHost` shows `host.importState: "complete"`.
   2. If the registry is in `bootstrap`, run `activateAuthority`. Restart all Entryway nodes into `registry-serving` as described in [Activate a fresh registry authority](#activate-a-fresh-registry-authority).
   3. Wait until `getPdsHost` reports fresh healthy samples (`health.state: "healthy"`, `health.fresh: true`).
   4. Enable placement with `transitionPdsLifecycle` (`command: "enable"`).

### Provide the PDS rotation key

Entryway adds its own keys to every imported `did:plc` identity. To do so, it needs the PDS's PLC rotation key, which is `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` on the PDS.

The key never goes through the admin page or XRPC. Both accept only a reference, `keyRef`: 1 to 32 letters, digits, hyphens or underscores, starting with a letter or digit.

#### Prepare the key file

Entryway reads the key itself from `<hostId>.<keyRef>.key` in the directory `PDS_ROTATION_KEY_DIR` (an absolute path). The file must meet these requirements:

- It holds the 64 hexadecimal characters, with an optional trailing newline.
- It has mode `0600`.
- It is not a symbolic link.

Create the file the way your platform allows:

- **Host with a file system.** Create the file with `umask 077` and put it in the directory.
- **Container image without mounted files.** Platforms such as Railway mount no files, so the container image also accepts a content variable. Set `PDS_ROTATION_KEYS` to one line per key, `<hostId>.<keyRef>=<64 hexadecimal characters>`.
  - At start, the entrypoint writes each line as `<hostId>.<keyRef>.key` with mode `0600` in a key directory.
  - It sets `PDS_ROTATION_KEY_DIR` to that directory and unsets `PDS_ROTATION_KEYS` before the service starts.
  - It refuses to start when `PDS_ROTATION_KEYS` and `PDS_ROTATION_KEY_DIR` are both set.

Every node that can receive the request needs the source when you enter the reference. Entryway reads it on whichever node answers, and a node without it refuses the request with `400`. Provision every node (for `PDS_ROTATION_KEYS`, redeploy each one) before you enter the reference.

#### Enter the reference

Enter the reference on `/admin/pds/<hostId>` in the **PLC Key Rotation** card, or call `setPdsRotationKey` with `{"hostId":"<hostId>","keyRef":"<keyRef>"}`.

- **Entryway's own keys.** If the key is Entryway's own hot or recovery key, the page says so.
- **Other refusals.** Any other refusal (no such file, wrong mode, wrong length, a symbolic link) gets one message that names no path and shows no content.

#### What Entryway does with the key

When you enter the reference, Entryway stores the key encrypted under the registry keyring. A key that fits no account still lets the import complete and stays stored.

Rotation starts once the import has completed and the nodes serve the registry. Entryway then takes these actions:

- It adds its own hot key and the offline recovery key to every imported `did:plc`. Existing keys, handles and services are kept, and the new keys follow the existing ones.
- It checks each account against the PLC directory.
- It deletes the stored key in the same transaction that settles the last account.

> **Note:** Backups of the database taken while a rotation is open contain the encrypted key.

#### Remove the key source

> **Caution:** Entryway deletes only its own encrypted copy, when the rotation completes or you discard the key. The file, or the `PDS_ROTATION_KEYS` variable, stays on the server until you remove it.

Once the reference is stored, no node needs the source. Remove it from every node that has it: delete the file, or delete the variable and redeploy each node.

### Track PLC key rotation

Read progress with `getPdsKeyRotation` or the **PLC Key Rotation** card. The response never contains the key. It reports whether a key is stored, its `did:key`, per-account counts, and the accounts left unaltered.

Each account ends in one state:

| State      | Reason                    | Meaning                                                                          |
| ---------- | ------------------------- | -------------------------------------------------------------------------------- |
| `verified` | none                      | Both Entryway keys are listed in the PLC directory                               |
| `excluded` | `not-did-plc`             | A `did:web` identity has no PLC log                                              |
| `excluded` | `account-left-host`       | Deleted, departed or moved to another host since the import                      |
| `excluded` | `points-elsewhere`        | The PLC head names another PDS; forwarded calls are refused, except deactivation |
| `excluded` | `tombstoned`              | The identity is tombstoned                                                       |
| `excluded` | `too-many-rotation-keys`  | Adding the keys would exceed five                                                |
| `excluded` | `unsupported-identity`    | The head fails Entryway's own signing rules, for example it has no handle        |
| `blocked`  | `rotation-key-missing`    | No key is stored                                                                 |
| `blocked`  | `rotation-key-not-listed` | The stored key is not one of the account's rotation keys                         |
| `blocked`  | `rotation-discarded`      | The key was discarded first                                                      |

Excluded accounts are never signed for:

- **Log line.** Each excluded account is written to the node's log as a single line, `{"event":"pds-key-rotation.excluded","hostId":…,"did":…,"reason":…}`.
- **CSV download.** The page shows at most 500 accounts, so the card offers every account that is not `verified` as a CSV download. The file is `/admin/pds/<hostId>/key-rotation.csv`, with columns `did,state,reason,last_error`.
- **`did:web` identities.** Entryway does not rotate a `did:web` identity. Its holder changes the DID document.

Rotation ends and discarding work as follows:

- **Completion.** The rotation completes, and the key is deleted, when no account is `pending` or `blocked`.
- **Wrong key.** A wrong key leaves the account `blocked` and the key stored until you replace or discard it.
- **Entering a reference again.** It loads the file again, replaces the stored key, and retries every account that is not `verified`, even after completion. `getPdsKeyRotation` then reports `open` again.
- **Discarding.** `discardPdsRotationKey` deletes the stored key at once.
- **Discarding before the import completes.** The rotation stays open without a key.
- **Discarding after the import completes.** The rotation ends, and the unfinished accounts are listed as `blocked`.
- **Restarts.** Entryway needs no restart after you enter a reference again or discard the key.

### Documented limits

- **Delete accounts only after the import completes.** A batch that is sent again is checked against the PDS, and a deleted account makes the whole batch fail with `PdsAccountNotFound`.
- **Pre-existing PLC `rotationKeys` are preserved, and Entryway's keys are added.** Rotation never removes or reorders an existing key.
  - The old PDS key stays listed and outranks Entryway's keys, so whoever holds the PDS configuration can still change those identities.
  - Until an account is rotated (it is blocked or excluded), Entryway-signed PLC operations (`updateHandle`, `signPlcOperation`) fail closed for that DID.
  - `updateHandle` refuses with `409 AuthorityNotDelegated` and leaves the PLC log unchanged.
- **HTTP export is all or nothing.** `--pds-url` fails and writes nothing in any of these cases:
  - A listing page has no `repos` array.
  - A repository has no DID.
  - The PDS repeats a cursor.
- **Takedowns are carried; scheduled deletions stay on the PDS.** See [Takedowns and scheduled deletions during import](#takedowns-and-scheduled-deletions-during-import).
- **Rate limits on the PDS.** The import now makes one extra admin request per account to read its takedown. If the PDS enables rate limits, add Entryway's address to `PDS_RATE_LIMIT_BYPASS_IPS` for the import.
- **Pre-existing PDS refresh sessions expire.** Existing PDS JWT refresh sessions are not exported and stop refreshing at cutover. Users sign in again with Email OTP or imported passwords.
- **Independent departures create departure holds.** Imported accounts have no Entryway genesis custody baseline. A later independent departure therefore records an `account_departure_holds` hold for operator reconciliation rather than automatic settlement.
- **Existing ePDS conversion is separate.** Converting an existing ePDS deployment (its existing user database and custom settings) remains tracked separately (TECH-697).

### Takedowns and scheduled deletions during import

Takedowns are carried into Entryway, and scheduled deletions stay on the PDS. The import behaves as follows:

- **Taken-down accounts.** The export marks a taken-down account with `takenDown: true`, and the `summary` counts them. The import keeps the account taken down at Entryway without telling the PDS, which already has it.
- **Pending deletions.** A pending-deletion account is imported as active or deactivated, following `deactivatedAt`. Its scheduled deletion stays on the PDS.
- **New scheduled deletions.** `deactivateAccount` with `deleteAfter` answers `400 InvalidRequest`; users schedule a deletion in account settings.
- **Live verification.** It reads every account's takedown from the PDS. A difference in either direction is `PdsTakedownMismatch`, which refuses the whole batch.
- **Exports without marks.** An export without marks, such as an old one, expects every account not taken down.
- **After the import.** Apply and reverse takedowns through Entryway ([Account takedown](data-custody.md#account-takedown)), not on the PDS. A takedown made directly on the PDS stops writes but is not seen by Entryway, so the user can still sign in here.

Check the export before you attest:

- Export after sign-ins and takedown changes are frozen.
- `--dry-run` needs the host attested and associated and an open import session, so it can run only after association pins the digest. It writes no account and lists the mismatches.
- Association pins the export digest. An attested host that is not yet associated can be attested again with a new export.
- A partial import cannot be cancelled, so once the host is associated a new export is not an option.

If an account mismatches:

1. Set that account's takedown on the PDS to match the export.
2. Rerun the import with the same file. Batches already imported are recognised and checked again.
3. Set the wanted state through Entryway.

## Run a PDS behind Entryway

These rules apply to every PDS associated with Entryway, whether it was empty or imported. Users and apps call the PDS, and the PDS forwards account methods to Entryway.

The stock PDS (`@atproto/pds` 0.7.1) does not tell Entryway about changes made to its own copy of an account. Make account changes at Entryway.

### Sign-in limits

Entryway counts these limits per client address, over 10 minutes:

- **`createSession`:** 60 requests.
- **`requestPasswordReset`:** 30 requests.

A PDS forwards the user's address in `X-Forwarded-For`. The shipped ingress replaces that header with the caller's address unless the caller is a trusted proxy.

A PDS that is not trusted therefore counts as one client for all its users, and they can get `429 RateLimitExceeded` together. To avoid this, add the PDS's outbound address to `TRUSTED_PROXIES` on the ingress (see [Deploy on Railway](deployment.md#deploy-on-railway)).

> **Caution:** `TRUSTED_PROXIES` also lets the PDS choose the address Entryway sees. List only your own PDSs.

- **Railway:** the setting does not work where `CLIENT_IP_HEADERS=X-Real-IP`, as on Railway, because the PDS sends only `X-Forwarded-For`.
- **OAuth apps:** these are unaffected, because users sign in at Entryway in their browser and not through the PDS.
- **Evidence:** this behavior follows from the two configurations and was not observed on a running system.

### Password reset on an imported PDS

Tell users of an imported PDS to request password resets at Entryway. A PDS that still stores a user's email answers `requestPasswordReset` itself, with its own code. Entryway does not know that code and refuses it (`400 InvalidToken`).

Accounts created behind Entryway store no email on the PDS and are not affected.

### Account takedowns

Take accounts down at Entryway, with Entryway's admin password or a [delegated key](#delegated-admin-keys) for that PDS, as described in [Account takedown](data-custody.md#account-takedown). Single records and blobs are [taken down](#delegated-admin-keys) at Entryway as well.

A takedown of an account that is made on the PDS is not reported to Entryway, which keeps signing the user in. A takedown of a record or blob is kept by the PDS alone, so it does not matter where it was made.

### Deactivating an account

Deactivate and reactivate accounts at Entryway: on the account's page, with `org.hypercerts.entryway.admin.setAccountStatus`, or with `com.atproto.admin.updateSubjectStatus` and its `deactivated` field, using Entryway's admin password or a [delegated key](#delegated-admin-keys) for that PDS. Entryway tells the PDS, and a deactivation ends every session of the account. When the user deactivates it through an app, the browser sign-in at Entryway stays. Before you reactivate the account, reverse a takedown and resolve a departure hold.

If the PDS does not confirm the change, Entryway answers `409 OperationRecoveryRequired`. Authorize the recovery on the account's page, then repeat the change. If something else fails after the change was saved, such as reaching the host's configuration or saving the result, Entryway answers `409 OperationPending` with a message that the change is saved: it keeps trying by itself, and you repeat the change later to check. In both cases, after a deactivation, also use **Revoke all sessions** (`revokeAccountSessions`): the sessions that existed ended with the first request, but the user may have signed in since.

`updateSubjectStatus` with both `takedown` and `deactivated` changes the takedown first. When the second change fails, the message says that the takedown change is in force. `409 OperationPending` means the same, and that an operation on the account is unfinished: authorize its recovery if it needs one, then repeat the request. `503 PdsTakedownPending` means that the PDS has not confirmed the takedown change, and that the deactivation was not changed.

An access token that was already issued, from OAuth or from a password session, stays usable at the PDS until it expires, because the PDS verifies it without asking Entryway. That is at most five minutes, or two hours for the limited session of a taken-down account. This applies to a deactivation, a takedown and **Revoke all sessions**. The token cannot be renewed, and the PDS still refuses what it does not allow a deactivated or taken-down account.

A deactivation made on the PDS is not reported to Entryway, which keeps showing the account as active.

### Account email and password changes

Make both changes at Entryway:

- **Email.** The **Change email** form on the account's page, `org.hypercerts.entryway.admin.updateAccountEmail`, or `com.atproto.admin.updateAccountEmail` with Entryway's admin password or a [delegated key](#delegated-admin-keys) for that PDS, but not for an account that has a role in the console. Each sets an unconfirmed address and removes the password, app passwords, sessions and browser sign-in link. The form asks you to type the account's handle.
- **Password.** `org.hypercerts.entryway.admin.updateAccountPassword`, or `com.atproto.admin.updateAccountPassword` with Entryway's admin password or a [delegated key](#delegated-admin-keys) for that PDS, with the same exception. Each sets the password, ends all sessions and deletes app passwords. The admin console has no form for it.

A [PDS operator](#roles) can use the form and the two `org.hypercerts.entryway.admin` methods, but not for an account that has a role in the console: that needs a fleet administrator. After a change by an operator or with a delegated key, the person's browser sign-in at Entryway stays. After an email change it no longer opens the account.

Through the PDS, the two `com.atproto.admin` methods always fail with `401 AuthRequired`. The PDS forwards your PDS admin password, which Entryway refuses, and it refuses a delegated key itself.

While the address is unconfirmed, browser Email OTP sign-in and password reset cannot restore access (`409` "Account requires repair"). Restore access in one of two ways:

- **Backup email:** the user recovers through an existing backup email at `/recover`.
- **New password:** you set one at Entryway as above. The user then opens `/recover/email`, enters their handle or DID and that password, and sets or confirms their address with a mailed code. An app can also confirm the address on file, using `com.atproto.server.createSession`, `requestEmailConfirmation` and `confirmEmail`.

### Invite codes

Create, list and disable invite codes on the **Invites** page (`/admin/invites`), or with `createInviteCodes`, `listInviteCodes` and `disableInviteCodes` under `org.hypercerts.entryway.admin.*`. The stock methods for invite codes work at Entryway as well; see [below](#stock-methods-for-invite-codes).

A [PDS operator](#roles) creates, sees and disables only codes that are bound to one of their PDSes.

A code that still has uses is a secret: whoever holds it can create an account. The page and `listInviteCodes` show it to every administrator, and a bound code also to the operators of its PDS. An operator sees who created a code only when it was the operator. A code that was made with a [delegated admin key](#delegated-admin-keys) names the id of that key to all of them. The list keeps the DIDs of the accounts that used a code, also after an account has moved to another PDS or left Entryway. Entryway writes no code into a URL or a log line.

- **Create.** One request creates 1 to 100 codes for each account it names, at most 1,000 in all. An account named more than once still gets at most 100. Each code has 1 to 1,000 uses.
- **At most 10,000 unused codes for one PDS.** A PDS operator, and a [delegated admin key](#delegated-admin-keys) whoever made it, cannot bring a PDS above 10,000 bound codes that nobody has used. Disabled codes count, because they stay stored, and codes of others for the PDS count too. The request is refused with `409 OperationConflict` and creates nothing. There is room again when codes are used. A fleet administrator in the console and `ADMIN_PASSWORD` are not limited.
- **Owner.** A code can belong to an account, which lists its own codes with `com.atproto.server.getAccountInviteCodes`. That answer has the stock fields only: neither the PDS of a code nor the administrator who created it.
- **Bind to a PDS.** A code bound to a PDS puts the new account on that PDS, ahead of the default placement. A request that names another `pdsId` is refused with `InvalidInviteCode`, as an unknown code is. This holds whether or not a code is required (`inviteCodeRequired`).
- **A bound code does not open its PDS.** While that PDS is disabled, draining, unhealthy or retired, the sign-up is refused with `PdsLifecycleIneligible`. An unused code does not block the retirement of its PDS.
- **Arrivals.** An account that [arrives from another server](incoming-migration.md) has its destination chosen before it presents a code. A bound code only restricts it: the code is refused when the destination is another PDS.
- **Disable.** A disabled code cannot be enabled again. Accounts it already created stay, and a sign-up or arrival that already started with it can still finish. To disable every code of an account, pass its DID in `accounts` to `disableInviteCodes`. The method does not report a code that does not exist.

Once any code exists, the browser sign-up form shows a field for one, also when no code is required. The exception is the `random` [handle mode](architecture.md#signup-handle-modes): when no code is required, Entryway creates the account at once, so the user is never asked for a code and the account goes to the default PDS. An application can select that mode. A sign-up through XRPC takes a code in every mode.

**A code held by a failed sign-up.** A sign-up that fails half-way can leave its code reserved for the email address, and the next sign-up of that address uses it again. If the code cannot serve that sign-up, because it was disabled or is bound to another PDS, a different valid code replaces it, and so does no code when none is required. The held code gets its use back. The sign-up form shows the held code, and lets the user change it only when it is bound to a PDS. A sign-up or arrival that can still finish keeps its code.

**Several nodes.** Until every node runs a release that has the Invites page, create no bound code and no code for an account. A node of an earlier release ignores the binding and accepts the code for any PDS. It also shows an account every stored field of the account's codes, including the DID of the administrator who created them. Both apply again if you go back to an earlier release.

#### Stock methods for invite codes

Entryway serves the stock methods in this table, because the PDS refuses them as managed by Entryway. Call them at Entryway with its admin password, or with a [delegated key](#delegated-admin-keys) that allows `invite`:

| Method | With `ADMIN_PASSWORD` | With a key |
| --- | --- | --- |
| `com.atproto.server.createInviteCode`, `createInviteCodes` | Codes for any PDS | Codes bound to the key's PDS. An account elsewhere is refused with `403`, and then no code is created |
| `com.atproto.admin.getInviteCodes` | Every code | The codes bound to the key's PDS |
| `com.atproto.admin.disableInviteCodes` | Any code | The codes bound to the key's PDS; others are left as they are, without a word |
| `com.atproto.admin.disableAccountInvites`, `enableAccountInvites` | Any account | An account on the key's PDS; any other gets `403` |

- `createInviteCodes` and `disableInviteCodes` refuse a field that the stock method does not have. `createInviteCode` ignores such a field, as the stock method does, but refuses `hostId`: ignored, it would give a code for any PDS. To bind a code to a PDS with the admin password, use `org.hypercerts.entryway.admin.createInviteCodes`.
- `getInviteCodes` adds `hostId` to each code: the PDS it is bound to, or `null`. `sort` is `recent` (newest first) or `usage` (most used first). Codes that are used while you read the pages by `usage` can appear twice or be missed.
- **Stop new codes for an account.** At Entryway an account gets a code only when an administrator creates one for it. After `disableAccountInvites`, creating a code for the account is refused with `400`, by every method and on the **Invites** page. Its existing codes still admit; disable them with `disableInviteCodes` and its DID in `accounts`. `enableAccountInvites` allows new codes again. `invitesDisabled` in `getAccountInfo` shows the state. A repeated `disableAccountInvites` with another `note` replaces the note.
- **What is kept.** Each change leaves an [audit record](deployment.md#observe), `admin-invites-disabled` or `admin-invites-enabled`, with the optional `note` and who made it. The records stay after the invites are enabled again and after the account is deleted, and no method shows them. A repeat that changes nothing leaves none.
- **Accounts that are gone.** The invites of a deleted or departed account can still be enabled, which removes the entry that they are disabled. They cannot be disabled any more.

**Several nodes.** Use `disableAccountInvites` only after every node runs a release that has it. An earlier release still creates codes for the account, and while an account is disabled it refuses to associate or retire a PDS. Before you go back to an earlier release, call `enableAccountInvites` for every account that is disabled, also for deleted and departed ones. No method lists them; this query on the database does:

```sql
SELECT key AS did FROM key_value_state WHERE namespace = 'entryway:invites-disabled';
```

### Service authentication setting

Keep `PDS_ENTRYWAY_REQUIRE_SERVICE_AUTH` off on the PDS. It is off by default, and the check of a new PDS does not detect it.

When it is on, takedown, handle sync, deletion and sign-up fail because the PDS refuses these calls from Entryway:

- **Calls with admin Basic credentials:** `updateSubjectStatus`, `getSubjectStatus`, `updateAccountHandle` and `deleteAccount`.
- **Unauthenticated calls:** `reserveSigningKey` and `createAccount`.

### Account deletion and handle changes

Do not delete accounts or change handles on the PDS directly:

- **`com.atproto.admin.deleteAccount`** on the PDS removes the account there and leaves it active at Entryway.
- **`com.atproto.admin.updateAccountHandle`** on the PDS only records a change that the DID document already shows. It cannot start one; handles are changed at Entryway.

**Change a handle for a user.** Call `com.atproto.admin.updateAccountHandle` with `did` and `handle` at Entryway, with its admin password or a [delegated key](#delegated-admin-keys) for that PDS that allows `account-write`. The console has no form for it. Entryway signs the change of the DID document with its own rotation key, publishes it and tells the PDS.

- **The user's rules hold.** Reserved names, the length and form of a name under a hosted domain, and the proof that an own domain names the account apply as they do to the user. The stock method of a PDS without an Entryway lets an administrator skip the rules for its domains; Entryway does not.
- **Refusals.** `409 AccountUnavailable` for an account that is taken down: reverse the takedown first. `409 AuthorityNotDelegated` when Entryway's rotation key is not in the DID document. `409 HandleNotAvailable` and `400 InvalidHandle` as for the user.
- **Unfinished changes.** When the PLC directory or the PDS does not confirm a change that was saved, the answer is `409 OperationRecoveryRequired`: authorize the recovery on the account's page, then repeat the change. `409 OperationPending` means that it is saved and Entryway keeps trying, or that another change of the account is unfinished; the message says which.
- **Roles stay with the DID.** A new handle does not change who can sign in to `/admin`. But `addAdmin` and `addOperatorGroupMember` look up a handle at the moment you use it, and the holder of a key for a PDS can give any free handle to an account there. Add administrators and operators by their DID.

## Activate a fresh registry authority

Before you activate a fresh, empty registry authority, complete these prerequisites:

- Stage, check, attest, and associate at least one stock PDS host.
- Complete any pending `existing-stock` account imports, so every associated host reports `importState: "complete"` or `"none"`.

Then activate the authority and enable placement:

1. Activate the authority from `/admin/authority`, or write `{"expectedGeneration":1,"commandKey":"<unique-key>"}` to a `0600` file and call `activateAuthority`. Confirm the phase transition:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/activate.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.activateAuthority
   curl -fsS -u "admin:$ADMIN_PASSWORD" \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getAuthorityPhase
   ```

   `activateAuthority` switches the shared authority phase from `bootstrap` to `registry-serving` once.

2. Stop and drain every bootstrap node. Then restart every node with the same registry keyring, target allowlist, CA bundle, and public signing configuration.

   Activation and these restarts are one maintenance step:
   - From the moment of activation, every node that started in `bootstrap` fails `/_readyz`.
   - The ingress refuses requests with 503 and `Retry-After: 2` until the first restarted node is ready.
   - Staggering the restarts gains nothing, because no node serves until it has restarted.

   A node that has not restarted stays alive but not ready, and exposes only administration and health routes. Its `/_ready` reports `fingerprint.authority` as `bootstrap` while `authorityPhase.phase` is `registry-serving`, because the phase is shared. It refuses a second activation with 409.

   The step is done when every node reports `fingerprint.authority` `registry-serving` and the same `fingerprint.digest`; see [Compare what each node loaded](deployment.md#compare-what-each-node-loaded).

3. Enable placement on the host once `getPdsHost` reports healthy, fresh samples (`health.state: "healthy"`, `health.fresh: true`). Write a `0600` file with `revision` set to `host.activeRevision` and `expectedLifecycleVersion` set to `host.lifecycleVersion`, both from `getPdsHost`, then call `transitionPdsLifecycle`:

   ```json
   {
     "hostId": "pds-new",
     "command": "enable",
     "revision": 1,
     "expectedLifecycleVersion": 0,
     "commandKey": "<unique-key>"
   }
   ```

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/lifecycle.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.transitionPdsLifecycle
   ```

   You can also enable placement from `/admin/pds/pds-new`.

Key serving and placement rules:

- **Zero enabled hosts.** A serving authority can run with zero enabled hosts. New placement requests fail until an operator enables a healthy associated host.
- **`enable` checks.** `enable` verifies consumed association evidence, current verifier policy, and fresh passing health results on both endpoints.
- **Placement order.** Placement selects eligible enabled, healthy, trusted hosts by configured `order` ascending and then `hostId`. It rejects any ineligible explicit target.
- **Ineligible hosts.** A signup targeting an ineligible host (such as a draining host) fails with `PdsLifecycleIneligible` (HTTP 409). It leaves no saved signup, email claim, or host reservation, so the user can sign up again immediately on another host.
- **Lifecycle changes.** Lifecycle changes (`enable`, `drain`, `retire`) use an internal lifecycle version and an audited transition contract.

## Observe registered host health

Entryway probes each associated host's public and internal `/xrpc/_health` endpoints without credentials. The same approved IP allowlist and explicit CA bundle used for outbound verification apply, and HTTP redirects are rejected.

The following table lists the health-sampler settings to configure identically on every node:

| Variable | Default | Accepted range | Constraint |
| --- | --- | --- | --- |
| `PDS_HEALTH_INTERVAL_MS` | `10000` | `1000`–`600000` ms | `2 × interval + timeout < 45000` ms |
| `PDS_HEALTH_TIMEOUT_MS` | `3000` | `100`–`10000` ms | Must allow a scheduler tick before the 45-second due window |

Plan fleet capacity and interpret health observations using these rules:

- **Concurrency.** Each Entryway process probes at most 4 hosts concurrently and rotates their starting order.
- **Cycle sizing.** For `N` associated hosts, allow at least `ceil(N / 4) * timeout` plus database and scheduling overhead for a full cycle.
- **Stale observations.** If that duration plus twice the interval approaches 45 seconds, observations can go stale. Add node capacity or reduce host count, and monitor freshness.
- **Fencing.** The database fences duplicate samplers. It records sample start time, outcome, and freshness, and `getPdsHost` reports safe health status.
- **Healthy.** Two consecutive passing aggregate observations establish or restore `healthy`.
- **Unhealthy.** Three consecutive failures establish `unhealthy`.
- **Expiry.** Observations expire after 45 seconds.
- **Split failures.** A split observation reports which route (public or internal) failed.
- **Lifecycle isolation.** Health observations never automatically enable placement or change lifecycle state.
- **Spaces migration status.** Entryway records `/xrpc/_health`'s `spacesMigration` object and projects it onto `health.spacesMigration` in `getPdsHost`, `listPdsHosts`, `getPdsHostStatus`, and `listPdsHostStatuses`, as well as on `/admin` and `/admin/pds/<hostId>`. On stock PDS `0.7.1` behind Entryway, `spacesMigration` reports `publisher: "entryway"` with 7 migration counters while `PDS_SPACES_MIGRATION` is `disabled` or `enabled`, and omits the summary counters (`{ "publisher": "entryway" }`) once `PDS_SPACES_MIGRATION=complete`. Entryway skips hosts where `spacesMigration` is absent and already-complete hosts during KEM backfill.

### Upgrade a managed PDS for Spaces

Upgrading a managed PDS to Spaces support is a **one-way** storage migration. Follow these steps in order:

1. **Back up first.** Stop or quiesce the PDS and back up `account.sqlite`, every per-actor SQLite store, and its data volume before upgrading. Stock PDS account-manager migrations `009-spaces-migration` and `010-spaces` and per-actor migration `002-spaces` are one-way; downgrading requires restoring the pre-upgrade backup.
2. **Upgrade with `PDS_SPACES_MIGRATION=enabled`.** Keep `PDS_SPACES_MIGRATION=enabled` (the stock `0.7.1` default) so the PDS runs migrations `009`/`010`, opens actor stores via its `002-spaces` sweep, and keeps `submitPlcOperation` permissive while `#atproto_kem` keys remain unpublished. Do **not** set `PDS_SPACES_MIGRATION=complete` yet.
3. **Verify Entryway KEM backfill.** Confirm Entryway runs the Spaces release (after a single coordinated multi-node schema cutover on PostgreSQL; see [Upgrade several nodes](deployment.md#upgrade-several-nodes)) with `SPACES_MIGRATION_PUBLISH_ENABLED=true`, `SPACES_MIGRATION_PUBLISH_INTERVAL_MS`, and `SPACES_MIGRATION_JITTER_WINDOW_MS` configured as needed. Behind Entryway, stock PDS reports `publisher: "entryway"` and never publishes PLC operations itself.
4. **Monitor convergence in Entryway.** Poll `getPdsHost` or `getPdsHostStatus` (`health.spacesMigration`) or watch `/admin/pds/<hostId>` until:
   - `storesMigrated === total`,
   - `keysPublished + unpublishable + deactivated === total` (zero unpublished active accounts), and
   - `failing === 0` and `sweepFailing === 0`.
   Investigate any `unpublishable` or `failing` accounts before proceeding.
5. **Switch to `PDS_SPACES_MIGRATION=complete` only after convergence.**
   > **Warning:** Never set `PDS_SPACES_MIGRATION=complete` while any publishable account still lacks `#atproto_kem` in PLC. Once set to `complete`, the PDS rejects any `com.atproto.identity.submitPlcOperation` omitting `atproto_kem` with `400 IncorrectKemKey` (`"Operation would remove the KEM key"`).
   Restart the PDS with `PDS_SPACES_MIGRATION=complete` and confirm `health.spacesMigration` reports `{ "publisher": "entryway" }` with counters omitted and the Admin UI displays `"Complete"`.
6. **Deactivated accounts and drill scope.** Deactivated accounts remain parked while deactivated; when an account reactivates, Entryway automatically unparks it and publishes its `#atproto_kem` key. The automated Atmosphere in a Box upgrade drill exercises the `disabled` → `enabled` → Entryway KEM drain → `complete` lifecycle in place on the single pinned `0.7.1` image; upgrading on-disk SQLite actor stores from an earlier release is upstream stock PDS behavior outside that drill.

## Health incident notifications

Health incidents notify two roles by email: the fleet contact and the host contact. Configure the contacts, then restart the nodes.

### Configure contacts

1. Mount a protected `0600` JSON contacts file on every Entryway node with identical contents, and set `PDS_HEALTH_CONTACTS_FILE` to its path. In the container image, you can set `PDS_HEALTH_CONTACTS` instead.
2. Configure SMTP delivery as described in [SMTP delivery configuration](deployment-profiles.md#smtp-delivery-configuration).
3. Restart every node after changing contacts.

```json
{
  "fleet": "entryway-ops@example.org",
  "hosts": {
    "pds-new": "pds-ops@example.org"
  }
}
```

You can restart the nodes one at a time. Until every node has restarted, these rules apply:

- A notice for a new incident goes to the contacts of whichever node records it, so it can reach either the old or the new address.
- A recovery notice always goes to the address that got the opening notice.

The change is complete when every node reports the same `fingerprint.healthContacts.digest`. The fingerprint shows a digest, never an address.

### Incident rules

Health incidents follow these notification and freshness rules:

- **Opening obligations.** The first failed aggregate observation opens an incident. It creates a durable notice obligation for each role (`fleet` and the host contact).
- **Repeated failures.** Additional failures while the incident is open create no extra opening notices.
- **Recovery obligations.** Two passing aggregate observations close the incident and create recovery obligations.
- **Deduplication.** If both roles resolve to the same normalized email address, Entryway sends one message per transition.
- **Ordering.** A recovery notice waits until that recipient's opening notice is delivered or permanently failed. It then sends to the recorded opening recipient.
- **Missing contacts.** A missing contact remains an unresolved obligation visible in `getPdsHost` until you configure contacts and restart the nodes.
- **Outbox.** Health notices share the durable mail outbox without OTP expiry or supersession.
- **Retries.** Transient rejections and unknown outcomes retry with backoff up to 5 minutes. Permanent rejections remain visible as `failed` for operator attention, although recovery notices may still be attempted to that address.
- **Duplicates.** A lost SMTP acknowledgement can cause a duplicate message even though intent is deduplicated. Delivery is not exactly once.
- **Status.** Status exposes roles and states, never email addresses.
- **Stale-monitoring sweep.** An independently scheduled, database-fenced sweep opens a monitoring-stale incident when an associated host has not produced a completed sample for 45 seconds. A host with no sample uses its association time as the initial deadline.
- **Sweep capacity.** The sweep examines up to 50 hosts per pass and persists its cursor. Ensure enough capacity to visit all hosts within the 45-second window.
- **Stale-incident closure.** Two later passing samples close the monitoring-stale incident.

> **Caution:** This worker cannot send notices during a complete Entryway or database outage. Maintain external outage monitoring.

## Change an associated host

To update an already associated host, stage and promote a successor revision. Use this procedure to do any of the following:

- Rotate its outbound PDS admin password.
- Rotate its inbound callback token.
- Change its `stagedIncomingMigration` mode.
- Re-trust the host after rotating Entryway's `JWT_PUBLIC_KEY_HEX` or `PLC_ROTATION_KEY_DID` (`changes: ["trust"]`, leaving endpoints and credentials unchanged).

The host keeps its association, accounts, lifecycle, and historical revisions, and serves the new revision only after promotion. All commands require the global administrator password.

### Stage, verify, and promote a successor

1. **Stage a successor.** Write a `0600` request file like a `stagePdsHost` request. Follow these rules:
   - Keep `hostId`, `serviceDid`, `publicUrl`, `internalUrl`, and `order` unchanged. Changing any of them fails with `PdsSuccessorIdentityChanged` (HTTP 409).
   - Set `expectedRevision` to the host's current `host.revision` from `getPdsHost`, and supply a new `idempotencyKey`.
   - Include only changed secrets. Omitted secrets carry forward from the serving revision, including a revoked inbound token, which carries forward as revoked.
   - State `stagedIncomingMigration` explicitly. Omitting it sets `false`.
   - A successor that changes nothing is refused as an invalid request.

   Then run:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/successor.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.stagePdsHost
   ```

   You can submit the **Stage Successor Revision** form on `/admin/pds/pds-new` instead. Staging leaves the serving revision, lifecycle, verifier policy, and health untouched.

2. **Apply the change on the PDS and restart it.** Entryway never writes to the PDS. Update the PDS administrator password, callback token, or build on the host and restart it.

3. **Check the candidate revision.** Call `checkPdsHost` on the candidate revision. It uses the serving verifier policy:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data '{"hostId":"pds-new","expectedRevision":<candidate-revision>}' \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.checkPdsHost
   ```

   Entryway performs no test write. Verifier policy transitions and reauthorization are refused while a candidate revision is pending.

4. **Review in-flight work.** Call `getPdsHost` (`?hostId=pds-new`) and inspect these fields:
   - `candidate`: lists the candidate revision and which dimensions change (`outbound`, `inbound`, `mode`, `trust`).
   - `unfinished`: counts claimed incoming migrations and reservations whose destination is this host.
   - `unfinished.import`: reports the host's existing-stock account import. It is `open` while an import session is open, `pending` while no session is open but the import has not completed, and `none` once it completes.

   Managed moves whose **source** is this host are not included in `unfinished`, yet promoting the host strands them too.

5. **Promote the candidate.** Write a `0600` request file referencing the candidate's latest passing, unexpired `receiptId`:

   ```json
   {
     "hostId": "pds-new",
     "revision": 2,
     "receiptId": "<check-receipt-id>",
     "idempotencyKey": "<unique-key>",
     "configurationApplied": true,
     "restartedBeforeCheck": true
   }
   ```

   Add `"modeDeclared": true` if and only if `stagedIncomingMigration` changes. A missing or surplus `modeDeclared` fails as an invalid request. Then call `promotePdsHost`:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/promote.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.promotePdsHost
   ```

   You can also promote from `/admin/pds/pds-new`.

   Promotion has these effects:
   - It updates only the serving revision and the verifier policy's revision. Lifecycle stays unchanged.
   - Health does not carry forward.
     - The host is excluded from new placements until two passing health samples arrive under the new revision, about two health intervals.
     - A single-host fleet refuses signups meanwhile.
   - Between the PDS restart and promotion, administrator calls for existing accounts still use the old credential and may fail.

6. **Optional: Withdraw a pending candidate.** To abandon an unpromoted candidate, use `/admin/pds/pds-new` or call `withdrawPdsHost`. For the call, write `{"hostId":"pds-new","revision":2,"commandKey":"<unique-key>"}` to a `0600` file:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/withdraw.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.withdrawPdsHost
   ```

   Withdrawal is safe to repeat and restores the serving revision as the staged revision. A withdrawn candidate cannot be checked or promoted.

### Change staged incoming migration mode

A mode change is any successor whose `stagedIncomingMigration` differs from the serving revision. Entryway provides no drain specifically for a restart, upgrade, or mode change.

- **Blocking work.** Both `stagePdsHost` (for a successor) and `promotePdsHost` fail with `PdsModeChangeBlocked` (HTTP 409) while any unfinished work targets the host. That work is any of the following:
  - A claimed incoming migration.
  - A reserved or dispatched incoming-arrival reservation.
  - An external import.
  - A managed move whose destination is this host.
  - A signup.
  - A standalone signing-key reservation whose operation is incomplete.
  - An unfinished existing-stock account import on this host (`import` is `open` or `pending`).
- **Source-side moves.** Managed moves whose source is this host are not counted in this block. Promotion strands them as pinned work.
- **Unfinished import blocks every successor.** A host whose existing-stock import has not completed (`unfinished.import` is `open` or `pending`) refuses `stagePdsHost` (for a successor) and `promotePdsHost` with `PdsModeChangeBlocked`. This applies to any change, including a credential-only one.
  - The import session and the accounts it committed are pinned to the serving revision. A promotion would leave the session unable to take another batch, complete or cancel.
  - Complete the import first.
  - Cancelling an import before any account commits closes the session but leaves the host's import pending, so successors stay refused until a later import completes.
- **After unfinished work finishes.** The mode change succeeds.
  - Any unclaimed incoming offer prepared under the old revision fails with `ArrivalDestinationChanged`.
  - The user prepares the arrival again once the host is healthy under the new revision.

### Saved work and revision pinning

Promotion never updates revision pins on in-progress work. Started work remains on its original revision and never switches credentials:

- **Unclaimed and undispatched work.** Unclaimed incoming offers fail with `ArrivalDestinationChanged`. Reserved but undispatched registration, import, or move reservations on the old revision are refused.
- **Claimed and dispatched work.** Claimed arrivals, dispatched signups, and managed moves (including managed moves where this host is the source) are refused before any further request to the host. They stay pending until operator recovery.
  - No `org.hypercerts.entryway.admin.*` endpoint releases them.
  - An uncertain external attempt is recovered through `POST /_operations/status` and `POST /_operations/recovery` with Entryway administrator credentials. See [Supported operator recovery](shared-operations.md#supported-operator-recovery).
- **External imports.** Only an external import's first dispatch checks the serving revision. Promotion alone does not refuse later calls, but they use the destination client's configured origin and administrator password.
  - Rotating the PDS password causes later calls to fail until operator recovery (`OperationRecoveryRequired`).
  - Stranded items in `unfinished` also block later mode changes and host retirement.
- **Settled accounts.** Settled accounts and account-scoped operations without a saved revision follow the host's serving revision.

### Rotate the outbound PDS admin password

1. Have the PDS operator generate a new administrator password and deliver it through a protected channel.
2. Wait until `getPdsHost` reports nothing in `unfinished` (`import` must be `none`) and no managed moves out of the host are active. On an existing-stock host, finish its account import first: a credential-only successor is refused while the import is `open` or `pending`.
3. Stage a successor with the new `outboundPassword`.
4. Have the PDS operator update the password and restart the PDS.
5. Run `checkPdsHost`, and then run `promotePdsHost`.

Administrator calls for existing accounts fail during the window between the PDS restart and promotion. Any external import still running fails with `OperationRecoveryRequired` once the password changes, unless its client configuration matches.

### Rotate or revoke the inbound callback token

To rotate the inbound callback token:

1. Generate 32 random bytes as unpadded base64url (never reused from another host) and deliver it to the PDS operator through a protected channel.
2. Stage a successor with the new `inboundToken`, configure and restart the PDS, run `checkPdsHost`, and run `promotePdsHost`.

The old token verifies until promotion, and the new token verifies afterward. The stock check does not exercise the inbound token (`inbound: "unproven"`), and the reference PDS does not send it today. Rotating therefore updates only Entryway's stored verifier.

Entryway does not automatically revoke the superseded token. Once nothing needs it, permanently revoke it:

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data '{"hostId":"pds-new","revision":<revision>}' \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.revokePdsCallback
```

Revocation applies by token across the host:

- **Scope.** Revocation covers every stored credential row for that host with the same token, across active, pending, and superseded revisions. The token is never valid again on that host.
- **Authentication and retries.** `revokePdsCallback` uses global administrator authentication. It is safe to repeat to finish a partly revoked host.
- **Conflicts.** Staging a successor with a revoked or reused token, or promoting a candidate whose token was revoked on another revision, fails with `OperationConflict` (HTTP 409).
- **Omitted token.** Omitting `inboundToken` on a successor carries a revoked token forward as revoked. You can stage and promote that successor normally.
- **Limits.** Revocation does not change the outbound PDS password, prove inbound callbacks, or grant administrator routes.
- **Separate secrets.** Keep the global administrator password separate from every host's inbound and outbound secrets.

### Limits of the stock check

Entryway verifies a host only through the stock check, which has three parts:

- The service DID.
- OAuth authorization-server metadata on both URLs.
- An authenticated administrator read using the stored password.

The check has these limits:

- **Substituted backends.** It cannot detect a different backend placed behind the same URLs that returns the same DID and accepts the same password.
- **Restarts and upgrades.** Plain restarts and upgrades are not re-checked, because health sampling is unauthenticated.
- **Builds.** Operators confirm PDS builds out of band.

## Drain and retire a host

To retire a PDS host cleanly, follow this order:

1. Drain its accounts onto an eligible destination host.
2. Confirm that no placements or open operations remain.
3. Explicitly release retained obligations.
4. Call `transitionPdsLifecycle` with `retire`.

Neither `releasePdsRetention` nor `retire` contacts any PDS or deletes data or backups.

### Stop new placements or start a managed host drain

You have two draining options:

- **Stop new placements only (`transitionPdsLifecycle` with `"command": "drain"`).** This immediately prevents new accounts from landing on the host without moving existing accounts. Existing accounts and operations keep their saved target.
- **Start an automated host drain (`startPdsDrain`, `POST /xrpc/org.hypercerts.entryway.admin.startPdsDrain` or `/admin/pds/<hostId>`).** This transitions the host to `draining`, which stops new placements. It also creates a drain run with one item per live account on the host, excluding `deleted` and `departed` rows.

To start a managed drain, write a `0600` request file containing these exact five fields. Set `revision` to `host.activeRevision` and `expectedLifecycleVersion` to `host.lifecycleVersion`, both from `getPdsHost`:

```json
{
  "hostId": "pds-old",
  "revision": 1,
  "expectedLifecycleVersion": 1,
  "targetHostId": "pds-new",
  "commandKey": "<unique-key>"
}
```

Call `startPdsDrain` or start the drain from `/admin/pds/pds-old`:

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data @/secure/drain-start.json \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.startPdsDrain
```

`targetHostId` must name an enabled, eligible destination host that can accept accounts immediately. Sending the exact same request again returns the original run.

The call can fail with these errors:

- **`PdsDrainConflict` (HTTP 409).** Any of these causes returns it:
  - `commandKey` is reused with different parameters.
  - `targetHostId` equals the source host.
  - A second run is started while one is active (when naming the current revision and lifecycle version).
- **`OperationConflict` (HTTP 409).** Any of these causes returns it:
  - A stale `revision` or `expectedLifecycleVersion`.
  - An ineligible `targetHostId`.
  - An unknown host.

After `startPdsDrain`, Entryway moves active accounts one at a time without user action or further commands:

- **Inactive accounts.** Inactive accounts (such as deactivated or `provisioning` accounts) are not moved and report `DrainAccountIneligible`.
- **Blobs that cannot be copied.** An account with more blobs than a move may copy, or with one that is taken down or missing on the source, is not moved and stays active. It reports `MigrationLimitExceeded` or `MigrationBlobsUnavailable`; the other accounts go on. See [What can be moved](#what-can-be-moved). Entryway tries the account again by itself.
- **Departure holds.** Host drains exclude accounts carrying a persisted departure hold (`account_departure_holds`) on their current hosting generation, and refuse drain admission. Entryway cancels any pre-existing unstarted drain item without modifying the account row or revoking credentials.
- **Move gate.** A move starts only while the source host is healthy (`sourceReadable`) and the destination can accept accounts (`destinationEligible`). Until both hold, remaining accounts wait without contacting either PDS.
- **Unreadable source hosts.** Planned draining requires a readable source PDS.
  - Recovering from an unreadable host requires the separately approved disaster-recovery procedure.
  - Changing placement metadata or host lifecycle state cannot restore unavailable repositories.
- **Staged incoming transfers.** Draining a staged destination stops new placements. It preserves the pinned recovery path (session refresh, source-head reapproval, signed handoff, and activation) for any already-claimed incoming transfer.
  - The unfinished transfer keeps its `provisioning` placement and reservation.
  - It blocks host retirement until all reservations and retention obligations are resolved.

### Monitor or cancel a drain run

Inspect the active run (or the most recent run if none is active) on `/admin/pds/pds-old` or with `getPdsDrain` (`GET /xrpc/org.hypercerts.entryway.admin.getPdsDrain?hostId=pds-old`):

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsDrain?hostId=pds-old"
```

A host with no drain run returns `{"drain":null,"gate":null}`. Otherwise, `drain` contains the run fields below, and `gate` sits beside it:

- **Run identity and state.** `hostId`, `id`, `state` (`active`, `cancelled`, or `complete`), `targetHostId`, and `version`.
- **Item counts (`counts`).** `pending` (waiting to start), `admitted` (started and unfinished), `complete` (moved), `cancelled`, and `abandoned`.
- **`finishing`.** `0` unless `state` is `cancelled`, in which case it equals the count of `admitted` moves still finishing. The `startPdsDrain` and `cancelPdsDrain` responses include it as well.
- **`errors`.** Up to 50 accounts carrying an error, each with `did` and `errorCode`.
- **`gate`.** `sourceReadable` and `destinationEligible` for an active run, otherwise `null`.

`getPdsHost` includes the same object as `drain`, so the run is at `drain.drain`, alongside `retirement`.

To cancel an active drain run, write a `0600` file with `"hostId"`, the run's exact `drainId`, and the current `expectedVersion`. Then call `cancelPdsDrain` (`POST /xrpc/org.hypercerts.entryway.admin.cancelPdsDrain`) or cancel from `/admin/pds/pds-old`:

```json
{
  "hostId": "pds-old",
  "drainId": "<run-id>",
  "expectedVersion": 1
}
```

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data @/secure/drain-cancel.json \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.cancelPdsDrain
```

Cancellation is forward-only and bound to the named run:

- **Replays.** Replaying the exact cancel request returns that cancelled run, even after a later `startPdsDrain`. It cannot cancel another run.
- **Conflicts.** `PdsDrainConflict` (HTTP 409) is returned for another host's run, an unknown run, a mismatched `expectedVersion`, or a non-active run.
- **Pending accounts.** They remain on the source host.
- **Abandoned moves.** Admitted moves that have reserved, signed, and written nothing are marked `abandoned`, with nothing sent to either PDS. This includes moves refused by the destination after admission.
- **Retrying abandoned moves.** A later `startPdsDrain` can move them once the destination is eligible.
- **Moves past reservation.** They finish normally. Nothing moves back.
- **Host state.** The host stays in `draining`. While a drain run is active, `transitionPdsLifecycle` with `enable` fails with `PdsDrainConflict`.
- **After cancelling.** `enable` restores placement even while `finishing` moves complete. You can also start a new drain run.

### Move one account to another host

An administrator can move a single account to another host, and so can a [PDS operator](#roles) who holds both hosts. It needs no drain run, and the source host keeps its lifecycle and its other accounts. Use the **Move to another PDS** form on the account's page (`/admin/accounts/<did>`), which asks you to type the account's handle, or `moveAccount`:

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data '{"did":"did:plc:…","targetHostId":"pds-new","transferId":"<new lowercase UUID>"}' \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.moveAccount
```

`transferId` names this move for good. Repeat the same request to resume the move or to read its outcome; use a new UUID for another move. The id of a move that the owner or a drain started answers `OperationConflict`.

Upgrade every node to a release that has this action before you use it. A node of an earlier release finishes such a move correctly, but it answers `OperationConflict` to every association and retirement of a host while the record of the move exists, until that node is upgraded. The same holds again if you go back to an earlier release.

#### What can be moved

- **Account.** It is `active`, not taken down, and has no departure hold, no departure in progress and no other unfinished move or arrival.
- **PLC key.** Entryway's PLC rotation key is one of the DID's rotation keys. An imported account that is still waiting for its [PLC key rotation](#track-plc-key-rotation) is refused with `AuthorityNotDelegated`.
- **Destination.** It is another host, `enabled` and healthy. The form lists only such hosts. The source host can be draining; it must answer.
- **Blobs.** At most 1,000. An account with more is refused with `MigrationLimitExceeded`, and nothing is changed.
- **Unavailable blobs.** None. Before it changes anything, Entryway asks the source about each blob. When one is taken down, or the PDS has no entry for it, it refuses the move with `MigrationBlobsUnavailable` and says how many there are. The PDS does not tell when only the file is gone from its storage; see [what Entryway does not prevent](data-custody.md#takedown-of-a-record-or-a-blob). [Restore the blobs](data-custody.md#takedown-of-a-record-or-a-blob) that are taken down, or have the records that use them deleted, and start the move again. When Entryway cannot read a status, it refuses with `UpstreamUnavailable`. Takedowns are lost in the move; repeat them afterwards.
- **Presigned downloads.** The source must not use `PDS_BLOBSTORE_S3_PRESIGNED_DOWNLOADS`. Entryway follows no redirect to the storage and finds this only after it has deactivated the account, so the move stops half-way. Turn the setting off on the source; Entryway then goes on by itself.
- **Bytes.** At most 256 MiB for the repository and the blobs together. Entryway learns the size only while it copies, after it has deactivated the account; see `MigrationLimitExceeded` below.

The rules on blobs also hold for a move that the owner starts. Entryway checks them before it mails the code and again before it uses the code, at most 10 times in 10 minutes for each account, and then answers `RateLimitExceeded`.

The limits on blobs and bytes are defaults, for every managed move. To change them, set `migrationMaxBlobs` (a count) or `migrationMaxBytes` (bytes) as positive whole numbers, without quotes, in the [`SERVICE_CONFIG_PATH` file](deployment.md#variables) of every node, then restart the nodes. Any other value stops startup with `InvalidServiceConfiguration`. No environment variable sets them. Entryway keeps the copy in its database, so make room for it. The limit on bytes also applies to each [repository read](#read-repositories).

#### What the move does

The owner is not asked. Entryway runs the same steps as for a drain:

- It signs the change of the DID document with its own rotation key. The document then names the destination, with a repository signing key and, if that host has one, an `#atproto_kem` key of the destination.
- It ends every session and grant and deletes the app passwords, when the source is frozen and again when the move completes. The main password stays. The browser sign-in at Entryway also ends, for every account of the same sign-in identity, unless a PDS operator started the move.
- It copies the repository and its blobs. [Spaces data is not copied](data-custody.md#spaces-limitation).
- It leaves the source PDS with an inactive copy of the account, which blocks the retirement of that host until you [release retention](#release-retained-obligations-and-retire-the-host).
- It leaves the account `active`.

A later independent departure of a moved account is held for operator reconciliation instead of settling by itself; see [Retained source after public departure](data-custody.md#retained-source-after-public-departure).

#### Follow, recover or cancel a move

The request waits for the move. When a proxy ends the request first, the move goes on. The account's page and `getAccountMove` show the account's current or latest move: its phase, both hosts, who authorized it (`owner`, `host-drain` or `admin`), the code of its last error and the time of its last change.

A move that stops after it was saved is one of these cases:

- **`OperationPending`.** Entryway tries again by itself, every 30 seconds.
- **`OperationRecoveryRequired`.** The outcome of a request to a PDS is unknown. Authorize its recovery with the form on the account's page (see [Supported operator recovery](shared-operations.md#supported-operator-recovery)). Entryway then goes on with the move.
- **`MigrationLimitExceeded`.** The account has more bytes than a move may copy, and it stays deactivated. Raise the limit as described above. Entryway then goes on with the move by itself.
- **`PdsLifecycleIneligible`.** The destination stopped accepting accounts. When the phase is `refused`, the move has ended without changing anything: start another one with a new `transferId`. When the move is unfinished, cancel it if it has not started; otherwise it needs operator reconciliation. The latter can happen on a move back to a host that the account had left.
- **`TargetAccountExists`.** The destination already holds this account, in a state that the move cannot use. Cancel the move if it has not started; otherwise reconcile it.
- **`IdentityChanged`.** The DID document changed during the move. Cancel the move if it has not started; otherwise reconcile it.
- **`SourceChanged`.** The account on the source PDS is not as the move left it. Reconcile it.

**Cancel move** on the account's page, or `cancelAccountMove` with `did` and `transferId`, gives up a move while it has reserved, signed and written nothing. It answers `abandoned`, or `kept` when nothing changed: the move has started or ended, Entryway is working on it at that moment, or the outcome of a request to the destination is unknown. In the last case authorize the recovery of that request; the move then goes on. Only a move that an administrator started can be cancelled here; to cancel those of a drain, cancel the drain run.

### Inspect retirement blockers and reference reconciliation

Before you release retention or retire a host, inspect its blockers on `/admin/pds/pds-old` or with `getPdsRetirement` (`GET /xrpc/org.hypercerts.entryway.admin.getPdsRetirement?hostId=pds-old`):

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsRetirement?hostId=pds-old"
```

#### Read the retirement report

`getPdsRetirement` returns `references` and a `report`. The `report` contains:

- **`placements`.** Counts of `active`, `deactivated`, `provisioning` and `other` accounts on the host. `other` is a row with an unrecognized status.
- **`departureHolds`.** Count of distinct DIDs carrying a persisted departure hold on the host.
- **`operations`.** Counts of `claimedArrivals`, `outboundMoves`, and `uncertainAttempts`; `reservations`, counted by purpose; `import` (`none`, `pending` or `open`); and `drain` (`none` or `active`).
- **`retention`.** Retained counts for `retainedSources` and `reservedKeys`, plus `released`: the latest retention release record (including `current: true` or `false`), or `null`.
- **`deletedAccounts`.** Retained count of deleted-account rows.
- **`samples`.** Up to 20 DIDs each for placed accounts, outbound moves, retained copies, and departure holds.

`references` takes one of three values:

- **`mapped`.** The checks pass.
- **`blocked`.** Placements, departure holds, or retained obligations block retirement.
- **`unmapped`.** Unrecognized records remain.

Releasing retention clears `blocked` to `mapped` only when retained obligations alone block the host.

`getPdsHost` includes the same `report` as `retirement`, including `retirement.samples`.

#### What blocks retirement

The `retire` lifecycle command fails with `PdsRetirementBlocked` (HTTP 409) while any of the following remain on the host:

- **Placements and holds.** Any placed account (`placements`: active, deactivated, provisioning, or other) or active departure hold (`departureHolds`).
- **Unfinished operations (`operations`).** Any of these:
  - A reserved or claimed signup, import, or arrival.
  - An unfinished move into the host.
  - An outbound move that is neither complete nor refused.
  - An unfinished standalone signing-key reservation.
  - A request to the host with unknown outcome.
  - An unfinished existing-stock account import (`operations.import` is `open` or `pending`).
  - An active drain run. A cancelled drain run does not block by itself, though any `finishing` move it left does.
- **Unreleased retained obligations.** Any of these:
  - Inactive source copies of accounts that moved away or publicly departed (`retention.retainedSources`).
  - Unused reserved keys (`retention.reservedKeys`), including unused keys left by recovered moves into the host and completed standalone signing-key reservations.
  - Rows of deleted accounts (`deletedAccounts`).

#### Reference reconciliation

Reference reconciliation governs how authority records affect both associating new hosts and retiring existing hosts once the registry is serving.

##### Records that do not block unrelated hosts

Reference checks skip moved-account repository and blob copy payloads and session state, so cost does not scale with moved account data. None of the following block associating or retiring unrelated hosts:

- **Sign-in and session records.**
  - Ordinary sign-in flows.
  - OAuth requests, tokens, and grants.
  - Password sessions.
  - Security challenges, versions, and limits.
  - Email-change and invite records.
  - Rate limits.
  - Queued mail of any purpose.
  - Sandbox synthetic test-client rows (`client:`).
- **Completed work.**
  - Completed password or email changes and operator custody refreshes, which write no host reference.
  - Completed registry signups with signed genesis and linked custody evidence. Once genesis KEM reservation lands, completed signups may also include a `reserve-kem-key` attempt (`com.atproto.server.reserveKemKey`) alongside `reserve-signing-key` and `create-account`, while legacy two-step signups continue to decode.
  - Signups refused by an ineligible host, which settle on refusal with no pending operation.
  - Completed handle changes.
  - Completed account status changes or deletions.
  - Signatures made for an account's holder, completed or refused after its custody was observed.
  - Completed managed moves: owner-initiated, drain-initiated, return moves, or recovered moves.
  - Managed moves refused at admission or abandoned before starting.

##### Host history asymmetry

Completed handle changes, status changes, deletions, post-reservation refused signups, and refused or abandoned moves count as history on the host they involved. They do not block retiring that host. They keep blocking association of a new host with that historical identity or address.

##### Completed managed moves

- **Destination.** It counts as the account's current host, blocking both association and retirement while the account remains placed.
- **Source.** It stays blocked until its inactive copy (`retainedSources`) is released.
- **Recovered with a second key.** If a destination move recovered with a second key after publishing, the first unused key counts under `retention.reservedKeys` on the destination until released.

##### Settled public departures and persisted departure holds

Departure receipts and active holds apply only to their source host and never block unrelated hosts:

- **Settled departures.** After settlement, the account row stays on its source host with status `departed`, paired with a departure receipt. The reference proof decodes both as `retention` references, which refuse source-host retirement until an operator releases retention.
- **Returned accounts.** After return, `hosting_generation` increments and historical `account_departures` receipts remain valid audit records.
  - Same-host return reclaims `source_host_id` as `placement`, clearing `retention.retainedSources`.
  - Different-host return keeps `retention` until retention release.
- **Persisted departure holds.** When a partial or non-qualifying departure writes an `account_departure_holds` row, the reference proof decodes it as a `placement` reference on its source host. An active hold blocks retiring the source host unconditionally, even after a retention release.

##### Records that still fail closed

Associating or retiring any host remains blocked (HTTP 409 `OperationConflict`, internally `PdsEnrollmentReferencesUnmapped` when unrecognized) while any of these exist:

- **Managed moves.** An unfinished managed move.
- **Arrivals and external imports.** A recorded incoming arrival claim or external import.
  - Entryway-signed moves also call `reserveKemKey` right after `reserveSigningKey` under the same operation (`incoming-kem-reservation`, `external-target-kem-key`, `reserve-target-kem-key:<head>`).
  - Arrivals store the reserved key in `arrival_reservations.kem_key`.
- **Standalone `reserveSigningKey` reservations.** An unfinished reservation, or one bound to an account's DID.
  - A standalone `reserveSigningKey` without a DID has no protocol correlation ID.
  - A lost response can leave an uncertain allocation, and a retry can allocate another key. Draining does not erase them.
  - Once completed, an unbound standalone signing-key reservation counts as a retained obligation (`retention.reservedKeys`) on its host until released. It keeps that address blocked for new association.
  - An unfinished signup with an unbound KEM or signing-key reservation remains blocked until completed or recovered. Entryway exposes no standalone unbound `reserveKemKey` endpoint, so `retention.reservedKeys` remains scoped to standalone `reserveSigningKey` reservations and unused move keys.
- **Unrecognized records.** Any of these:
  - Older signup records without signed genesis and linked custody evidence.
  - Independent user-authorized PLC signing evidence outside mapped history.
  - Any record the reference proof does not recognize.

### Release retained obligations and retire the host

Before you release retention, confirm all of the following:

- `getPdsHost` shows `host.lifecycle` as `draining` or `disabled`.
- `getPdsRetirement` shows zero placements, zero unfinished operations, and no active drain run.
- `references` is not `"unmapped"`.

While any retained obligation (`retainedSources`, `reservedKeys`, or `deletedAccounts`) remains unreleased, `getPdsRetirement` reports `references: "blocked"`. Releasing retention clears those blocks, so `references` becomes `"mapped"` for retirement.

1. Write a `0600` request file containing these exact five top-level fields:
   - `hostId`.
   - `expectedLifecycleVersion`, copied from `getPdsHost` (`host.lifecycleVersion`).
   - `expectedObligations`, with all three counts copied from `getPdsRetirement` or `getPdsHost`.
   - `acknowledgements`, with every acknowledgement set to boolean `true`.
   - `commandKey`.

   ```json
   {
     "hostId": "pds-old",
     "expectedLifecycleVersion": 2,
     "expectedObligations": {
       "retainedSources": 3,
       "reservedKeys": 0,
       "deletedAccounts": 1
     },
     "acknowledgements": {
       "returnNoLongerPossible": true,
       "operatorOwnsPdsDataAndBackups": true,
       "spacesDataNotCarried": true
     },
     "commandKey": "<unique-key>"
   }
   ```

   The three acknowledgements confirm that:
   - `returnNoLongerPossible`: moved accounts cannot return to this host.
   - `operatorOwnsPdsDataAndBackups`: retained copies of moved and publicly departed accounts on this host and their backups remain with the operator. Releasing or retiring erases nothing.
   - `spacesDataNotCarried`: Spaces data on this host was not carried by the moves.

   Missing fields, extra fields, or non-`true` acknowledgements fail with HTTP 400.

2. Call `releasePdsRetention` (`POST /xrpc/org.hypercerts.entryway.admin.releasePdsRetention`) or submit the retention release form on `/admin/pds/pds-old`:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/release-retention.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.releasePdsRetention
   ```

   Exact retries return the first release record. `PdsRetentionConflict` (HTTP 409) is returned, writing nothing, in any of these cases:
   - Any count differs from current host state.
   - The host is not `draining` or `disabled`.
   - Placements or open operations remain.
   - `expectedLifecycleVersion` is stale.
   - `commandKey` was reused with another request.

   > **Warning:** After a release, the host cannot be enabled again: `transitionPdsLifecycle` with `enable` fails with `PdsRetentionConflict`. The only next lifecycle step is `retire`.

   After a release:
   - If a new retained copy, reserved key, or deleted-account row appears, `retirement.retention.released.current` in `getPdsHost` becomes `false`. `retire` then refuses again until a new release covers the updated counts.
   - Deleted-account rows continue naming the host after release, so associating a new host at that address stays refused.

3. Call `getPdsRetirement` again. Confirm `report.retention.released.current: true` and `references: "mapped"`, along with zero placements, zero unfinished operations, and no active drain run.

   Also confirm that `host.lifecycle` in `getPdsHost` is `draining` or `disabled`.

4. Retire the host with `transitionPdsLifecycle`. Set `revision` to `host.activeRevision` and `expectedLifecycleVersion` to `host.lifecycleVersion`, both from `getPdsHost`:

   ```json
   {
     "hostId": "pds-old",
     "command": "retire",
     "revision": 1,
     "expectedLifecycleVersion": 2,
     "commandKey": "<unique-key>"
   }
   ```

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/retire.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.transitionPdsLifecycle
   ```

   You can also retire from `/admin/pds/pds-old`.

Retirement stops new health probes and stale-monitoring sweeps for the host while preserving prior incident records. Neither `releasePdsRetention` nor `retire` sends requests to any PDS or deletes data.

- Inactive copies of moved accounts and their backups stay on the PDS.
- Deleted-account rows stay in Entryway.
- Managing or deleting PDS data and backups remains the operator's responsibility.

## Rotate the registry keyring

To retire an old registry encryption key without disrupting health, lifecycle, or placement, follow these steps:

1. Add the new key to every node and compare the nodes.

   > **Caution:** While nodes differ, do not stage hosts or successor revisions and do not run `rewrapKeyring`. A credential written by a restarted node is encrypted under the new key. A node that does not hold that key yet takes itself out of service (see [If a node is left behind](#if-a-node-is-left-behind)).

   1. Add the new 32-byte base64 key to the keyring file (or `PDS_REGISTRY_KEYRING` variable) on every Entryway node.
   2. Keep the old key in `keys`, and set `activeKeyId` to the new key ID.
   3. Restart the nodes one at a time.
   4. Continue only when every node reports the new `fingerprint.keyring.activeKeyId`, both key IDs in `keyIds`, and the same `keyChecks` value for each key. See [Compare what each node loaded](deployment.md#compare-what-each-node-loaded).

   Equal key IDs with different `keyChecks` mean two nodes hold different keys under one name, for example two keyrings generated separately. Give every node the same keyring file before you go on.

2. Run `rewrapKeyring` once against any node, from `/admin/authority` or through XRPC. It re-encrypts these items:
   - The shared authority rows across every host and revision.
   - The Resend webhook signing secret, if one is stored.
   - A PDS rotation key held while a PLC key rotation is open.

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data '{"activeKeyId":"<new-key-id>"}' \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.rewrapKeyring
   ```

   `rewrapKeyring` returns `rewrapped`, `alreadyCurrent`, `conflicts`, and `retiredReplays`. It is safe to repeat or run concurrently. If `conflicts` is nonzero (a row changed during re-encryption), run `rewrapKeyring` again.

   If the node that answered has not loaded the new active key, `rewrapKeyring` fails with `PdsRegistryKeyringMismatch` (HTTP 409) and changes nothing. The ingress chose that node, so run the command with `-si` in place of `-fsS`. That shows the status line and the `x-entryway-instance` header of the answer:

   ```sh
   curl -si -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data '{"activeKeyId":"<new-key-id>"}' \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.rewrapKeyring | grep -i '^HTTP/\|^x-entryway-instance'
   ```

   After a 409, go back to the comparison in step 1 and find the node whose `fingerprint.keyring.activeKeyId` differs. Restart it with the new keyring. Do not call `rewrapKeyring` again to look for it.

3. Inspect keyring status on `/admin/authority` or with `getKeyringStatus` until `referencedKeyIds` lists only the new key:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getKeyringStatus
   ```

   If the old key is listed again, a node whose active key is still the old one wrote a new row. Compare `fingerprint.keyring.activeKeyId` on every node and restart the node that differs. Then run `rewrapKeyring` again.

4. Remove the old key from the keyring on every node and restart the nodes one at a time. The step is done when every node reports only the new key in `keyIds`.

   A node whose keyring lacks a key that is still referenced refuses to start with `PdsRegistryKeyUnavailable`, while the other nodes keep serving. If that happens, put the key back, finish step 3, and try again.

After you remove the old key, an exact replay of a `stagePdsHost` request submitted before the rotation fails with `PdsHostIdempotencyConflict`, reported over HTTP as `OperationConflict`.

### If a node is left behind

A node that lacks a referenced key withdraws itself. The following cases cover one node, every node, and mismatched key bytes.

#### One node is withdrawn

- **What happens.** With several nodes, each node checks every `PDS_HEALTH_INTERVAL_MS` that its keyring holds every key in `referencedKeyIds`. A node that lacks one stops being ready.
  - `/_readyz` answers 503 `unavailable`.
  - The node refuses every request with 503, including `/_ready`, and the ingress withdraws it.
  - The other nodes keep serving.
  - It stays that way until you restart it.
- **How to find it.** Check the node's log:
  - A `registry.keyring.unavailable` line shows `missingCount` and `referencedKeyIds`.
  - The `entryway.started` line shows the `keyIds` the node loaded.
- **Commands that reached the missing key.** An administrator command that reached the missing key before the node withdrew failed with `PdsRegistryKeyUnavailable` (HTTP 503). Other requests that need a stored password can still fail until the next check, with no new code.
- **Recovery.** Restart that node with a keyring that holds every referenced key, then continue the rotation at the step you were on.

#### Every node is withdrawn

No running node holds some referenced key, and the ingress answers 503 for everything.

- **How it happens.** Either of these causes it:
  - The only nodes that held a newly active key were removed, or rolled back to the old keyring, after they wrote under it.
  - A stray process with another keyring wrote to the shared database.

  A write under the new key is a staged host, a successor revision, or `rewrapKeyring`.
- **Prevention.** Never remove the last node that holds a key listed in `referencedKeyIds`. Roll forward instead.
- **How to find the key.** `/_ready` and the administrator commands are refused in this state.
  - Read `referencedKeyIds` from a node's `registry.keyring.unavailable` log line.
  - Compare it with the `keyIds` in its `entryway.started` line. The missing key is the difference.
- **Recovery.** Put the key with that ID and those exact bytes back into the keyring of the nodes and restart them. A keyring without it does not start either.
- **Lost key bytes.** If the key bytes are lost, restore the database from a backup taken before the row was written.

#### Same key ID, different key bytes

This is a different failure from a withdrawn node.

- The node starts, stays ready and is not withdrawn, but it cannot read stored credentials.
- `fingerprint.keyring.keyChecks` shows it, and so does the digest.
- Give that node the keyring file the other nodes use and restart it.

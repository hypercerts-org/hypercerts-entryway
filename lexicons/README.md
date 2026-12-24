# Lexicons

Lexicon schemas for the XRPC methods that Entryway itself defines. Each file's path is its NSID with `.` replaced by `/` (`org/hypercerts/entryway/admin/getPdsHost.json` defines `org.hypercerts.entryway.admin.getPdsHost`).

| Namespace                             | Methods                                                          | Served by                                                                                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org.hypercerts.entryway.admin.*`     | 24 queries and 50 procedures, plus shared objects in `defs.json` | `src/features/admin/xrpc-routes.ts`; `reconcile` in `src/http/xrpc-routes.mjs`; `registerScopeReference` in `src/features/oauth-authorization/xrpc-routes.mjs` |
| `org.hypercerts.entryway.signup.*`    | `requestCode`                                                    | `src/features/account-registration/xrpc-routes.mjs`                                                                                                            |
| `org.hypercerts.entryway.migration.*` | `requestMigration`, `getStatus`                                  | `src/features/pds-migration/xrpc-routes.mjs`                                                                                                                   |

The `com.atproto.*` methods Entryway also serves (`server.createSession`, `identity.submitPlcOperation`, and so on) are defined by upstream lexicons of the pinned reference PDS. They are not copied here: a second definition would drift from the one clients use.

## Extensions to `com.atproto.server.createAccount`

Entryway accepts and returns more than the upstream lexicon declares. A client that sends none of these behaves as against a stock PDS.

- **`pdsId`** (input, optional string): the host to place a new account on, or the destination of a migration. An ineligible host is refused with `PdsLifecycleIneligible` and never replaced by another.
- **`did` with `pdsId` and `token`** (input): instead of creating an account, move the caller's existing account to `pdsId`. `token` is the proof that `org.hypercerts.entryway.migration.requestMigration` emails. The answer is the new session plus a **`migration`** object (output) with at least `status` and `pdsId`. A new move is refused, before anything is changed and before the proof is used up, with `MigrationBlobsUnavailable` or `MigrationLimitExceeded` (409) when it could not copy the account's blobs, with `UpstreamUnavailable` (503) when that cannot be checked, and with `RateLimitExceeded` (429) after 10 such checks of the account in 10 minutes.
- **`verificationCode`** (input): the code `org.hypercerts.entryway.signup.requestCode` emails, when the caller has no verified browser session for the address.

## Administrator API

Every method except `reconcile` and `registerScopeReference` is authenticated as an administrator: an `/admin` browser session or HTTP Basic `admin:<ADMIN_PASSWORD>`. Those two accept only the HTTP Basic password. A session has one of two roles. A fleet administrator, and the password, can call every method. A PDS operator can call the reads `listPdsHostStatuses`, `getPdsHostStatus`, `listAccounts`, `getAccount`, `getAccountMove`, `listInviteCodes`, `listAdminKeys` and `getAdminKeyService`, and the procedures `setAccountTakedown`, `updateAccountEmail`, `updateAccountPassword`, `sendAccountEmail`, `setAccountStatus`, `revokeAccountSessions`, `deleteAccount`, `moveAccount`, `cancelAccountMove`, `authorizeAccountRecovery`, `createInviteCodes`, `disableInviteCodes`, `createAdminKey` and `revokeAdminKey`. A [delegated admin key](../docs/pds-registry.md#delegated-admin-keys) opens only `revokeAccountSessions`, for the accounts on its host; it is sent as HTTP Basic `admin:<key>`, or as a [UCAN container](../docs/pds-registry.md#keys-for-a-didkey-ucan) when it was made for a `did:key`. All work only for the hosts granted to the operator's groups; every other method, host and account answers `Forbidden`, and an account that does not exist answers like one on another host. `updateAccountEmail`, `updateAccountPassword` and `deleteAccount` also answer `Forbidden` to an operator for an account that has a role in the console, the operator's own included. A procedure reads the grants, the account's host and that role again in the transaction that makes the change. Procedures from a browser session also need the session's CSRF token in an `x-admin-csrf` header or a `_csrf` body property; the schemas do not declare `_csrf` and Basic requests do not need it (`InvalidCsrf`). Errors named in a method's `errors` are in addition to `InvalidRequest`, `AuthRequired`, `Forbidden` and `RateLimitExceeded`.

Conventions:

- **Timestamps** are Unix epoch milliseconds (`integer`), as the stores keep them. An `inviteCode` keeps the date strings of the stock definition it extends.
- **Optional versus nullable.** A property the server always sends is `required`; one that may have no value is also in `nullable` and is sent as `null`. A property that is only sometimes sent (for example `errors` on a drain run, which start and cancel answers omit) is neither.
- **Enumerations** use `knownValues`, so a new value does not break an existing client.
- **Open objects.** Lexicon objects accept undeclared properties, so these schemas do not replace the strict validation in `src/features/admin/operations.ts` (exact key sets, identifier patterns, `const true` confirmations).
- **No private signing keys in requests.** `setPdsRotationKey` takes a `keyRef` that names a server-side file, never the private key. (Other methods do take secrets, such as host credentials and the webhook signing secret; those are never returned or logged. `createAdminKey` returns a new secret once, or signed delegations, which are not secret.)
- **Patterns Lexicon cannot express** are stated in descriptions: `hostId` is `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`; digests are 64 lowercase hexadecimal characters; ids are lowercase UUIDs.
- **Runtime settings.** A `runtimeSetting`'s `value` can be any JSON value and is not declared, because Lexicon has no type for one; `updateRuntimeSettings` takes `settings` as `unknown`.
- **Import conflicts.** `importPdsAccountBatch` answers `PdsImportVerificationFailed` and `PdsImportBatchConflict` with a `mismatches` or `conflicts` array of `importDiagnostic` items next to `error` and `message`.

## Account methods

`signup.requestCode` takes the caller's email and answers `{}` whether or not the address has an account. `migration.requestMigration` and `migration.getStatus` authenticate a verified browser session (with its CSRF token in the body) or an Entryway-issued account credential; a PDS service token is refused. `getStatus` answers `NotFound` when the account has no managed migration.

## Keeping them true

The documents are hand-maintained; nothing generates TypeScript types from them, and `src/features/admin/types.ts` remains separate.

- `tests/contracts/lexicons.test.mjs` parses every document with `@atproto/lexicon`'s strict `parseLexiconDoc` (the grammar its own tools apply, which `Lexicons.add` does not enforce; for example, no inline objects as properties or array items), checks each path against its id, checks that the documents describe exactly the `org.hypercerts.entryway.*` routes the application mounts (name and query or procedure), and checks that every named error reaches clients under that name (`src/logging/request-event.ts` replaces any code it does not list with `RequestFailed`).
- `tests/contracts/admin-interface.test.mjs` checks the parameters, input and output of every successful administrator XRPC call, and the error name of every failed one, against these documents. It exercises 72 of the 74 `admin` methods; `reconcile` and `registerScopeReference` are called by the live contract suites.

To add or change a method, edit its document, change the route, and make sure a test in that file calls it. A route with no document, or an answer that does not match its document, fails that file.

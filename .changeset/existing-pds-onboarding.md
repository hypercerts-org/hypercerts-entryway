---
"hypercerts-entryway": minor
---

Support onboarding existing populated Bluesky reference PDS instances in place
without moving repositories or breaking existing `{ emptyStock: true }`
onboarding automation:

- **Existing-stock enrollment and import gating.** `attestPdsHost` now accepts
  `onboardingMode: "existing-stock"` with `exportDigest`,
  `expectedAccountCount`, and optional `trustUnconfirmedEmails` (default
  `false`). Associating an existing-stock host starts it with
  `importState: "pending"` and placement disabled; `activateAuthority` fails
  closed with HTTP 409 `AuthorityPhaseImportPending` until every associated host
  completes its import (`importState: "complete"`). Existing `{ emptyStock: true }`
  requests continue unchanged.
- **Admin import XRPC endpoints and operator CLIs.** Added
  `getPdsImport`, `startPdsImport`, `importPdsAccountBatch`,
  `completePdsImport`, and `cancelPdsImport` under
  `/xrpc/org.hypercerts.entryway.admin.*`, along with
  `scripts/export-pds-accounts.mjs` (`--sqlite` or `--pds-url`, skipping
  takedown and deleting accounts) and `scripts/import-pds-accounts.mjs`
  (`--dry-run`, `--trust-unconfirmed-emails`, chunked batches verified live
  against the PDS via `com.atproto.admin.getAccountInfos`). See
  [Onboard an existing stock PDS](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#onboard-an-existing-stock-pds).
- **Email binding policies and self-recovery.** Accounts with PDS-confirmed
  emails receive browser login bindings automatically, including shared-email
  multi-DID accounts in the account chooser. Unconfirmed-email accounts are
  imported without bindings by default (`trustUnconfirmedEmails: false`) so
  Email OTP sign-in denies takeover (`409` "Account requires repair"), while
  users with an imported main password can sign in via `createSession` and
  recover via tokenless `updateEmail` and `confirmEmail`. Operators who verify
  ownership out of band can opt in with `trustUnconfirmedEmails: true` and
  `--trust-unconfirmed-emails`.
- **Opt-in password and app-password migration.** Exporting a stopped PDS
  SQLite snapshot with `--include-passwords` and `--include-app-passwords`
  imports `atproto-scrypt-v1` main password hashes (transparently rehashed on
  first `createSession`) and `atproto-app-scrypt-v1` base32 app passwords
  (usable in `createSession`, visible in `listAppPasswords`, and revocable via
  `revokeAppPassword`). Pre-existing PDS refresh sessions expire at cutover,
  existing DID PLC `rotationKeys` are preserved unchanged (Entryway-signed PLC
  operations fail closed until delegated; `updateHandle` answers HTTP 409
  `AuthorityNotDelegated` instead of a generic 500), and independent departures of imported
  accounts create `account_departure_holds` for operator reconciliation; ePDS
  deployment conversion remains separate.
- **Successor revisions wait for the import.** `stage-successor` and
  `promote`, including a credential-only rotation, are refused with HTTP 409
  `PdsModeChangeBlocked` while the host's import is `open` or `pending`, so a
  promotion cannot strand an import that is pinned to the active revision.
  Rotate credentials after the import completes; cancelling an import before
  any item commits does not lift the refusal, because the host stays `pending`.
  Failed source-PDS admin reads during import verification no longer carry the
  upstream message: a 5xx reply returns `UpstreamUnavailable` (503) and any
  other failure returns `AccountUnavailable` (502).

This release adds `pds_host_imports`, `pds_host_import_items`, and new columns
on `pds_hosts`, which advances `schema_identity`. Because older nodes return
HTTP 503 on `/_readyz` and stop serving once the first upgraded node runs the
database migration, multi-node deployments require a **coordinated cutover**
following
[Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

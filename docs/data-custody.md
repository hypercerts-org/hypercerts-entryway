# Data model, identity custody, and migration

This document defines Entryway's account identity model, storage boundaries, PLC key custody rules, and migration pathways. For feature ownership and request flows, see [Entryway architecture](architecture.md).

## Account identity and ownership

Entryway uses the DID as the account primary key; no separate account UUID is required. Better Auth user IDs, browser-session IDs, devices, OAuth grants, and migration-operation IDs remain distinct identifiers.

### Shared-email and non-enumeration rules

Accounts remain isolated even when they share an email address:

- **Where email sharing is allowed.** Whole-PDS association import may preserve multiple accounts sharing a primary email. Individual incoming DID migration requires a unique destination email, which may differ from the source email (see [How incoming account migration works](incoming-migration.md)). Current storage support for shared claims does not by itself enforce individual-arrival uniqueness.
- **No email-based access or merging.** Access to one account never grants access to another sharing its email, and an email match alone never grants access or binds a DID. Linking an account to a login always requires proof of control over that account.
- **Unique targets for ordinary changes.** Ordinary signup cannot create a second DID for an email that already has an account. Email changes, account recovery, and administrator repairs cannot move an account to an email already claimed by another DID; moving one account to an unused email leaves sibling accounts unchanged.
- **PDS operators and delegated keys.** What follows holds for the holder of a [delegated admin key](pds-registry.md#delegated-admin-keys) as well, who can be a tool or a third party. A PDS operator never sees accounts, addresses or operations of another PDS in the admin console or its API, including accounts that share an email with one of theirs. Entryway does not say that such accounts were left out, and an operator who asks for an account by its DID, or tries to change it, gets the same refusal whether it is on another PDS or does not exist. Three answers depend on the whole fleet:
  - `EmailNotAvailable` for a new address that is already in use. Every signed-in user gets the same answer, and so does a delegated key that can change addresses.
  - `HandleNotAvailable` for a new handle that another account holds or has claimed, also an account that is being set up, taken down, departed or deleted. Every signed-in user gets the same answer, and so does a delegated key that can change handles.
  - Password login with an email address, which works only while one account has that address. An operator, or the holder of a delegated key, who sets a password can therefore learn, by signing in with the DID and then with the address, that another account shares it. Changing the address away and back shows the same.

  None of them names an account or a PDS, or says how many there are, and setting a password, an address or a handle leaves an audit record. The list of [invite codes](pds-registry.md#invite-codes) is an exception for accounts that left: it keeps the DID of every account that used a code of the operator's PDS.
- **Non-enumeration behavior.** Flows that start from an email never treat it as a single-account key or disclose whether the email belongs to zero, one, or several DIDs:
  - Signup and registration retry refuse an email shared by multiple DIDs only after mailbox verification.
  - Password login and standard-client password reset treat a shared email like an unknown address: login returns the ordinary invalid-credentials error, and password reset answers without sending mail. Each DID can still sign in by handle or DID; password reset for shared emails remains unimplemented.
  - Lookups expecting a DID or handle reject an email address with `InvalidRequest` based purely on input format, not account existence.

### Explicit browser bindings and account console selection

Sign-in verifies the email via OTP before resolving associated DIDs. One associated DID continues directly; multiple associated DIDs display an explicit account chooser before the original authentication or authorization flow resumes and establishes a DID-scoped session. Better Auth's email-level browser session remains separate from the selected-DID session.

The implementation enforces strict binding ownership:

- **Established bindings only.** Browser access resolves exclusively through an established `account_bindings` row for the persisted, verified Better Auth user. Startup initializes email claims only and creates no bindings. Existing active rows without a binding are denied browser access and cannot be claimed through signup or retry; restoring access requires an explicit trusted repair (no repair command or automatic backfill currently exists). The one exception is an imported account whose PDS email was unconfirmed and left unbound: with an imported main password its owner sets the email at `/recover/email` (see [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds)).
- **Atomic registration binding.** Registration records the verified owner user ID in its durable intent and commits the `account_bindings` row in the same transaction that activates the account. Retries and reconciliation reuse that saved user ID rather than searching by email.
- **Chooser and mailbox switching.** Storage schemas allow multiple DIDs to share a primary email claim and one Better Auth user to bind multiple DIDs while keeping Better Auth email unique. Existing migration and import adapters still allow sharing; target policy restricts that exception to whole-PDS association import. After OTP verification, the chooser retains the verified user identity and rechecks live bindings when resuming or submitting a choice. Switching mailboxes checks the verified session and current flow, restarts sign-in without carrying the selected DID forward, and requires fresh proof. The chooser never creates bindings; joining-PDS association import for existing stock PDS hosts (`onboardingMode: "existing-stock"` via `pds_host_imports` and `pds_host_import_items`) creates bindings only for confirmed PDS emails—or unconfirmed emails when explicitly attested with `trustUnconfirmedEmails: true`—while existing ePDS deployment conversion remains separate work. Adding Entryway's PLC keys to imported DIDs is the operator-entered rotation described under [PLC rotation-key and departure-hold boundaries](#custody-boundaries).
- **Request-carried console DID.** On `/account`, a single binding opens settings directly while multiple bindings show a chooser. The chosen DID travels in `/account?did=<selected-DID>` and in each action form. Every page read and CSRF-checked `POST` rechecks the live verified user-to-DID binding; stale, foreign, or revoked selections fail rather than falling through to a sibling DID. Forms carry no session ID, so signing in again as the same user on the same device does not invalidate a form for a still-bound DID. Selection is request-carried and adds no storage schema.

### Current storage ownership and database layout

The following table records current storage ownership across Entryway and hosting PDS instances.

| State | Domain or system owner | Current representation |
| --- | --- | --- |
| Account identity and status | Accounts | `accounts`, keyed by DID |
| Login identity binding | Accounts | `account_bindings`, unique DID and nonunique Better Auth user |
| Email and handle claims | Accounts | Primary claims may repeat across DIDs and coexist with a pending primary-email change; backup claims cannot overlap primary claims, and backup and pending claims are mutually exclusive |
| Verified browser identity and sessions | Access / Better Auth adapter | Better Auth-owned tables |
| Device-to-account membership | Access | Indexed provider membership by DID and device ID |
| Clients, grants, and protocol state | Access / OAuth provider adapter | Provider stores, partly using namespaced JSON storage |
| Current placement | PDS fleet, exposed through Accounts | `pds_id` in the account row; the PDS registry supplies hosts |
| Transfer progress | PDS fleet workflow | Managed move journals (`migration:history`, `migration:operations`) and versioned workflow and checkpoint tables (`migration_workflow`) |
| Public custody evidence | Identity | Import-time and directory-observed custody inventory; not a complete key lifecycle registry |
| Repository, blobs, and repository key | Hosting PDS | Reference PDS-managed storage |
| Spaces data and KEM private key (`#atproto_kem`) | Hosting PDS | Reference PDS-managed actor storage (`space*`, `space_record_blob`, and the private KEM keypair) |
| Spaces KEM publication state | Identity and PDS fleet | Per-DID publication state (`spaces_kem_migrations`) and fleet-wide pacing and backoff state (`spaces_kem_migration_state`), added with the Spaces schema migration |

Entryway stores account authority, browser authentication, OAuth state, mail, and workflow journals in one authority database: `account-authority.sqlite` under `STATE_DIRECTORY` (default `/data`) for SQLite, or the configured PostgreSQL database. Tables use purpose-based names without project prefixes: `accounts` stores DID authority, `account_bindings` links a DID to a verified Better Auth user (distinct from Better Auth's own `account` table), `email_claims`, `handle_claims`, and `backup_emails` hold account claims, `migration_reservations` holds destination reservations, `key_value_state` holds namespaced JSON state, and `schema_identity` records the exact fresh schema asset hash. Upstream PDS configuration keys retain their mandated names.

Database access runs through Drizzle ORM `1.0.0-rc.4` on SQLite or PostgreSQL. Single-node deployments support either backend; multi-node deployments require PostgreSQL. Both backends enforce identical identity, uniqueness, and atomicity rules, keeping dialect-specific indexes, JSON queries, timestamps, and error translation inside the database adapter.

Schema changes advance through forward-only Drizzle migrations verified by `schema_identity` (see [Database configuration and contracts](database.md)), and backups must match the release schema generation on restore (see [Backup, restore, signing keys, and rollback](backup-and-recovery.md)). Mail payloads stay stored only while queued or claimed; terminal outcomes clear proof tokens and administrative content. For coordination and outage boundaries, see [Shared account operation ownership and recovery](shared-operations.md) and [Deployment lifecycle](deployment-profiles.md). Existing ePDS deployment conversion remains a separate product requirement.

## Logical model

The following entity-relationship diagram illustrates Entryway's target domain relationships, including multiple DIDs per verified auth user, host placement, repeatable transfer history, and public custody records. It does not prescribe physical tables for upstream OAuth provider data.

The PDS registry is implemented (see [Stage a PDS configuration](pds-registry.md#stage-a-pds-configuration)). Managed account moves record repeatable transfer history in `migration:history` and support retained-host return (`src/features/pds-migration/publish-retained-return.mjs`), and `migration_workflow` allows multiple completed workflows per DID while enforcing at most one active workflow via a nullable unique `active_did` column.

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryColor":"#EDE9FE","primaryTextColor":"#172B4D","primaryBorderColor":"#65538A","secondaryColor":"#DBEAFE","tertiaryColor":"#F0FDF4","lineColor":"#45556C","textColor":"#172B4D","fontFamily":"Arial"}}}%%
erDiagram
  ACCOUNT ||--o| LOGIN_BINDING : has
  AUTH_USER ||--o{ LOGIN_BINDING : owns
  AUTH_USER ||--o{ BROWSER_SESSION : authenticates
  ACCOUNT ||--o{ DEVICE_MEMBERSHIP : remembers
  DEVICE ||--o{ DEVICE_MEMBERSHIP : contains
  ACCOUNT ||--o{ GRANT : authorizes
  OAUTH_CLIENT ||--o{ GRANT : receives
  PDS ||--o{ ACCOUNT : hosts
  ACCOUNT ||--o{ TRANSFER : moves_through
  ACCOUNT ||--o{ CUSTODY_RECORD : records
  ACCOUNT {
    string did PK
    string email
    string handle UK
    string current_pds_id FK
    string status
  }
  LOGIN_BINDING {
    string did PK
    string auth_user_id FK
  }
  AUTH_USER {
    string user_id PK
    string verified_email
  }
  BROWSER_SESSION {
    string session_id PK
    string user_id FK
    datetime authenticated_at
    datetime expires_at
  }
  DEVICE {
    string device_id PK
  }
  DEVICE_MEMBERSHIP {
    string did FK
    string device_id FK
  }
  OAUTH_CLIENT {
    string client_id PK
  }
  GRANT {
    string grant_id PK
    string did FK
    string client_id FK
    string granted_scope
  }
  PDS {
    string pds_id PK
    string service_did
    string endpoint
    string lifecycle
  }
  TRANSFER {
    string operation_id PK
    string did FK
    string source_pds
    string target_pds
    string phase
    int version
  }
  CUSTODY_RECORD {
    string record_id PK
    string did FK
    string public_key_reference
    string purpose
    string custodian
    string lifecycle
  }
```

Key cardinality and session rules in this model:

- **DID and user bindings.** Each DID is the account primary key and holds at most one `account_bindings` row, while one Better Auth user (`account_bindings.user_id`) can bind multiple DIDs and primary email claims may repeat across DIDs. Better Auth email stays unique.
- **Session scope.** `BROWSER_SESSION` represents the email-level Better Auth session, not selected-DID authentication. Security revocations invalidate every Better Auth session for the shared user, with two exceptions. A change by a [PDS operator](pds-registry.md#roles) keeps them, because the shared user can have accounts on PDSes that the operator does not administer. A deactivation with a token of the account (`com.atproto.server.deactivateAccount` from an app, a password session or the PDS) keeps them, because such a token proves one DID and not the mailbox. All that belongs to the DID ends in every case, including the device memberships. In these two cases the user's unfinished sign-ins end too, also one that is for another account, so a browser that keeps its session has to sign in again to open the account. Ordinary verified email changes retain sessions on the previous user while atomically rebinding only the selected DID to the verified destination user without migrating sessions. OAuth and account data remain DID-scoped (see [Login and application authorization](architecture.md#login-and-application-authorization)).
- **Provider and transfer invariants.** Device membership requires uniqueness on `(did, device_id)`. Grant and session persistence retains the upstream OAuth provider's real cardinalities and token-family semantics; the logical `GRANT` entity does not replace the provider's schema. A DID may accumulate many historical transfers while holding at most one active transfer at a time.

## Transaction and storage rules

Every feature and database adapter must preserve these storage and concurrency invariants:

- Keep identity binding, email authority, and claim changes atomic on both SQLite and PostgreSQL.
- Await asynchronous database operations and carry one transaction context through all authority changes.
- Use database-backed ownership and conditional updates across application instances.
- Claim mail attempts and workflow execution atomically, and reject stale completions.
- Increment rate counters and supersede challenges atomically across instances.
- Isolate pinned Better Auth table knowledge inside an adapter with upgrade contract coverage.
- Never split an authority transaction across unrelated provider API calls without equivalent consistency guarantees.
- Journal an operation before issuing its external side effect.
- Use stable operation IDs, version checks, and idempotent checkpoints.
- Treat a timeout as an unknown outcome; observe remote state before retrying a mutation.
- Reconcile local placement, DID document, and PDS state after interruption.
- Keep snapshot payloads outside account rows and verify their manifest and digests before reuse.
- Retain history when completing a transfer, releasing only its active-operation reservation.

The database foundation implements these constraints, namespaced JSON state, and pinned provider-table integration inside the database boundary, alongside repeatable transfer history for managed moves. For backup, restore, signing-key rotation, and rollback procedures, see [Backup, restore, signing keys, and rollback](backup-and-recovery.md) and [Shared account operation ownership and recovery](shared-operations.md).

## Custody boundaries

Hosting location and identity authority are independent concerns. Moving an account between managed PDS instances preserves its DID and Entryway relationship. Each PDS keeps its private repository signing key, and Entryway uses only the public reference during identity operations. Repository signing and PLC rotation are separate authorities.

### PLC rotation keys and genesis priority

Following the [Rust Entryway custody design reference](reuse-assessment.md#custody-design-reference), Entryway holds a hot PLC rotation key for routine operations, the operator maintains an offline recovery key, and a user may optionally supply an independent recovery key during genesis, migration, or any authorized PLC operation.

For new account genesis, rotation key priority is:

1. Optional user recovery key, if supplied.
2. Operator offline recovery key.
3. Entryway hot PLC rotation key.

This priority order does not require exactly three rotation keys. When an existing PDS joins Entryway, Entryway must preserve its existing PLC rotation authority within valid PLC rules and limits rather than mechanically overwriting it or assuming the repository signing key serves as recovery authority.

New registration requires the public-only `plcRecoveryKeyDid` operator recovery reference. The ordered genesis rotation list is selected before PDS key allocation and stored in the pending intent so later deployment default changes do not alter it. A saved signed genesis operation is reused unchanged. If unsigned pending work requires a hot signer that is no longer available, it stays pending with `RequiredSignerUnavailable`. Public key references alone do not verify private-key backup or operational recovery readiness.

### Destination `#atproto_kem` key rules

Every Entryway-signed move names the destination PDS's own reserved `#atproto_kem` key and never the previous host's key, because a current PDS refuses a DID document naming a KEM key it does not hold:

- **Fresh-create moves** (default-mode incoming arrival, external import, and managed moves) read the key from `reserveKemKey` immediately after `reserveSigningKey`.
- **Existing-account moves** (staged arrivals and retained returns) read the key from the destination's `getRecommendedDidCredentials`.
- **Allowed omission.** A move omits `#atproto_kem` only when the destination reports none: HTTP 501, HTTP 404, the XRPC `MethodNotImplemented` error code, a 0.5.x catch-all HTTP 400 `InvalidRequest` with the exact message `No service configured for com.atproto.server.reserveKemKey`, or existing-account credentials that omit `atproto_kem`.
- **Fail-closed outcomes.** Every other response—5xx errors, network failures, authorization refusals, or a 200 reply with a null, missing, or unparseable `did:key`—fails closed with nothing signed, created, or published. A 0.5.x destination configured with an AppView responds 401, so fresh-create moves to it fail closed. Any client-supplied staged move naming a different `#atproto_kem` is refused before recording or publication. For arrival persistence rules, see [How incoming account migration works](incoming-migration.md).

### Spaces key custody, publication, and access

Entryway manages public `#atproto_kem` publication in PLC while each hosting PDS retains exclusive custody of the private KEM keypair and Spaces data.

- **Genesis `#atproto_kem` reservation.** New account signups always reserve `#atproto_kem` via `com.atproto.server.reserveKemKey` immediately after `reserveSigningKey` and include it in the signed genesis operation. Signup follows the same allowed-omission and fail-closed rules as fresh-create moves.
- **Existing-account KEM backfill.** Behind Entryway, stock PDS 0.7.1 sets its publisher state to `"entryway"` and does not publish `#atproto_kem` keys itself. Entryway publishes `#atproto_kem` for eligible accounts using its hot PLC rotation key while preserving every other DID document fact.
- **Backfill defaults, pacing, and triggers.** Backfill defaults to enabled (`SPACES_MIGRATION_PUBLISH_ENABLED=true`, `SPACES_MIGRATION_PUBLISH_INTERVAL_MS=4500`, `SPACES_MIGRATION_JITTER_WINDOW_MS=86400000`); invalid values fail startup with `InvalidSpacesMigrationConfiguration`. Multi-node deployments share database-backed pacing and a global PLC backoff (`30s` to `1h`) on HTTP `429`, `5xx`, or timeouts. Three triggers feed publication: a periodic reconcile and seed scan, post-move or activation enqueueing, and a non-throwing `onTokenCreated` priority bump when an OAuth grant includes a `space:` scope (priority rows skip start jitter and publish pace).

The following table defines how the KEM backfill worker handles each account state, custody condition, and host readiness signal.

| State or signal | Worker action | Re-entry condition |
| --- | --- | --- |
| `active` and `takedown_ref` is null on an eligible host | Publish (respecting jitter, pace, and backoff; priority `1` skips jitter and pace) | None |
| `deactivated` | Park (`next_attempt_at` is null; no PLC call or pace consumed) | Unparks atomically on account activation |
| Taken down (`takedown_ref` is not null) | Park (`next_attempt_at` is null; no PLC call or pace consumed) | Unparks atomically when takedown is reversed on an `active` account |
| `provisioning`, `deleted`, or `departed` | Exclude from seeding and drop any existing row | Seeded only once `active` or after return |
| Active migration or transfer | Defer transiently without recording a permanent failure | Retries after the transfer completes |
| `did:web` or tombstoned DID | Mark permanently `unpublishable` (`did-web` or `tombstoned`) | None (terminal) |
| `AuthorityNotDelegated` (such as `existing-stock` imports awaiting `plc-key-rotation`) | Exponential transient backoff (`1m` to `24h`) | Next due retry or rotation completion |
| `signing-key-not-held` or `#atproto_pds` endpoint mismatch | Exclude without signing (`signing-key-not-held` or `wrong-host`) | Re-evaluated on managed move, return, or reconciliation |
| Pre-0.7.1 host (`_health.spacesMigration` absent) or `PDS_SPACES_MIGRATION=complete` (`publisher: "complete"`, or `publisher: "entryway"` with summary omitted) | Skip host during selection and seeding | Re-included automatically if `_health` later reports a summary |

Clients send `com.atproto.space.*` and `com.atproto.memberspace.*` requests directly to the hosting PDS origin; Entryway does not proxy Space data. Stock PDS 0.7.1 enforces `ACCESS_FULL` (`com.atproto.access`) on authenticated Space endpoints:

- **OAuth sessions.** Require matching `space:` scopes granted at Entryway.
- **Main-password sessions (`com.atproto.access`).** Have full Spaces access without OAuth `space:` scopes.
- **App passwords (`com.atproto.appPass` and `com.atproto.appPassPrivileged`).** Rejected with HTTP `400 InvalidToken`.
- **Taken-down sessions (`com.atproto.takendown`).** Accepted on exactly five export routes (`com.atproto.space.listSpaces`, `com.atproto.space.exportSpaceMeta`, `com.atproto.space.getRepo`, `com.atproto.space.listBlobs`, and `com.atproto.space.getBlob`) and rejected on all other authenticated Space routes.

### Signer isolation and directory audit observations

Entryway separates private signing material from durable custody records:

- **Signer isolation.** The concrete PLC signer holds private key material in an ECMAScript private field, and public-update authorization receives only unsigned facts and the candidate CID.
- **Unsigned history.** `custody_operations` stores immutable unsigned public facts, and `custody_history` stores signature-release authorization events; identical retries are no-ops, changed event identity or operation facts conflict, and schema changes advance through forward-only Drizzle migrations.
- **Immutable directory observations.** `custody_observations` retains immutable public evidence and the configured PLC directory URL even after newer snapshots supersede them; retries with a changed directory, owner, or evidence conflict. Observations commit atomically with history and the fenced last-observed snapshot. Signing events never promote authority.
- **Provenance and validation.** Entryway trusts the configured PLC directory for canonical branch selection, historic timestamps, and nullification. Publication provenance is recorded as `directory-observed-publication`, and nullification provenance is recorded as `directory-asserted-nullification` (not independently verified historic recovery timing); both require matching immutable supporting observations. Synthetic fixtures can record fixture-confirmed publication but cannot assert directory nullification, and signed events cannot carry directory evidence. Because signed operation CIDs cover the signature, unsigned history cannot recompute them; the concrete signer or validated directory observation supplies the binding, and storage verifies canonical DAG-CBOR SHA-256 CID shape. Envelopes, DIDs, recomputed CIDs, supported keys, and predecessor-linked surviving signatures are validated with the pinned library. An unexplained regression or branch change without explicit nullification of the previous head keeps the old snapshot and fails. Tombstone is recorded as observed state rather than irreversible finality, with no clock patch or custom recovery validator.
- **Operator custody refresh and PLC mail.** The internal `refreshCustodyObservation(did)` helper acquires a `custody-observe` admission, never grants account access, never mutates bindings, and never clears uncertain writes. Conflicting pending admissions block refresh, and the helper is restricted to internal operator tooling rather than a public route. PLC confirmation uses durable mail delivery (challenge and mail queue commit together before SMTP dispatch), while other legacy XRPC mail flows remain unchanged. Public identity qualification covers optional-key addition and bounded departure with destination service auth on the unchanged stock PDS; full repository and blob migration and recovery qualification remain separate.

The following diagram summarizes how account holders, Entryway signing modules, offline and user recovery keys, hosting PDS instances, and the PLC directory interact.

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryTextColor":"#172B4D","lineColor":"#45556C","edgeLabelBackground":"#FFFFFF","fontFamily":"Arial"},"flowchart":{"nodeSpacing":40,"rankSpacing":50,"curve":"linear"}}}%%
flowchart LR
  user["Account holder<br/>Standard PLC confirmation"]
  identity["Owning feature<br/>Authorized PLC operation"]
  signer["Entryway hot PLC key<br/>Routine signing"]
  offline["Operator offline PLC key<br/>Recovery authority"]
  recovery["Optional user PLC key<br/>Independent authority"]
  plc["PLC directory<br/>Public operation history"]
  host["Hosting PDS<br/>Private repository signing key"]
  inventory["Custody inventory<br/>Public references and history only"]
  user -->|"Confirm authorized change"| identity
  identity -->|"Request permitted signature"| signer
  signer -->|"Signed operation for submission"| plc
  offline -->|"Authorized recovery operation"| plc
  recovery -->|"Authorized operation without operator cooperation"| plc
  host -->|"Expose repository public key"| identity
  identity -->|"Record authority changes"| inventory
  classDef violet fill:#EDE9FE,stroke:#65538A,color:#172B4D,stroke-width:2px;
  classDef blue fill:#DBEAFE,stroke:#315582,color:#172B4D,stroke-width:2px;
  classDef mint fill:#DCFCE7,stroke:#32694D,color:#172B4D,stroke-width:2px;
  classDef peach fill:#FFEDD5,stroke:#8A5A2B,color:#172B4D,stroke-width:2px;
  class identity,signer violet;
  class user,offline,recovery blue;
  class host,inventory mint;
  class plc peach;
```

The following table defines custody ownership and remaining operational work for every key and credential class.

| Material | Custody direction | Rule and remaining operational work |
| --- | --- | --- |
| Email proof and browser credentials | Access / Better Auth | Destination login binding; expiry, revocation, freshness, and retention remain separate |
| Hot PLC rotation signing key | Entryway signing module | Routine authorized operations; see [Rotate or recover the Entryway hot PLC key](backup-and-recovery.md#rotate-or-recover-the-entryway-hot-plc-key) |
| Offline PLC recovery key | Operator, offline | Recovery authority; see [Rotate or use the operator offline recovery key](backup-and-recovery.md#rotate-or-use-the-operator-offline-recovery-key) |
| User recovery key, when supplied | User or user-authorized custodian | Optional PLC rotation authority; may be added at signup, during incoming migration, or through an authorized PLC operation |
| Repository signing private key | Hosting PDS | Distinct from PLC rotation; never copy into Entryway account or workflow state; rotated via managed move to a fresh destination PDS (moving back to a retained host reuses its former key) or fresh-PDS recovery |
| Spaces KEM private key (`#atproto_kem`) | Hosting PDS | Distinct from PLC rotation and repository signing keys; created and held exclusively in PDS actor storage and never copied into Entryway account or workflow state. Entryway persists and publishes only the public `did:key` reference. Rotated on fresh-destination moves, reused on retained-host returns, and excluded from post-move keys on departure settlement |
| Registry keyring | Operator, on every node | Encrypts stored host credentials; distinct from repository signing and PLC rotation keys |
| Delegated admin key | Issued by Entryway to an administrator or an operator, for one PDS | Shown once and stored as a digest only; expires, and ends with the right of its creator. Distinct from the PDS admin password, which Entryway still never hands out. See [Delegated admin keys](pds-registry.md#delegated-admin-keys) |
| UCAN root signing key | Operator, on every node; used only by the root signer | Signs only the root of an admin grant that is issued to a `did:key`. On its own a stolen key gives no access: a root counts only while its grant is stored. Distinct from the JWT, PLC and repository keys; optional and replaceable. See [Delegated grants](#delegated-grants) |
| Outbound PDS admin password | Operator, per host revision | Stored encrypted under the registry keyring; distinct from repository signing and PLC rotation authority. Entryway uses it for account changes and moves, and on behalf of an administrator or a delegated key to [take down records and blobs](#takedown-of-a-record-or-a-blob) and to [read repositories](#repository-reads-by-an-administrator) |
| Inbound callback verifier | Operator, per host revision | Stored as a digest only; distinct from repository signing and PLC rotation authority |
| OAuth issuer key | Access / provider adapter | Coordinated cutover via `"trust"` successor revision; see [Rotate or roll back the OAuth and JWT issuer key](backup-and-recovery.md#rotate-or-roll-back-the-oauth-and-jwt-issuer-key) |
| Public custody records | Identity | Public purpose, fingerprint, custodian, lifecycle, and change history |

### What whoever runs a PDS can do

Entryway decides who signs in, but the PDS holds the repository and its signing key, and answers at its own address. Whoever runs the server of a PDS can therefore, for the accounts on it:

- read, change and withhold the repository and its blobs, and sign records as the account;
- call Entryway as the account with a service token, which the signing key signs. That reaches what a session of the account reaches without a mailed code, such as changing the handle or deactivating the account. A change that needs a mailed code still needs it;
- name any authorization server for the PDS. Apps that ask the PDS believe it. The admin console does not: it signs an account on a PDS of this Entryway in through Entryway only; see [Who can sign in to the console](pds-registry.md#who-can-sign-in-to-the-console).

They cannot set the email address or the password at Entryway, or open its account settings. A [role as PDS operator](pds-registry.md#roles) is a separate grant.

**Accounts that were imported are the exception.** An import takes the address, whether it is confirmed, and with `--include-passwords` the password from the PDS. Whoever ran the PDS before can have chosen all three, so they may still be able to sign in as an account at Entryway, and nothing records it. If the account has a role in the admin console, they get that role. Give such a role to a DID whose account is not on the PDS before you import it, or have the person confirm the address and set a new password first.

The DID of an imported account can still list the PLC rotation key of its PDS, because no import removes an existing key. Whoever holds that key can point the DID at another server.

### Delegated grants

An [admin key for a `did:key`](pds-registry.md#keys-for-a-didkey-ucan) (UCAN 1.0) has no secret. Entryway signs its root with the UCAN root signing key, the holder can delegate less to other keys without asking Entryway, and each request carries the whole chain and an Invocation that the caller signed. **The stored grant is the authority**, and the signatures only show who may use it. Entryway checks both on every request.

| Threat | What stops it |
| --- | --- |
| The root signing key is stolen | A root that Entryway did not issue has no stored grant and is refused. The thief needs the key of a holder, or write access to the database, to do anything |
| A holder's key is stolen or misused | Revoking the grant ends it and everything delegated from it at the next request. Entryway cannot revoke one further delegation alone, so holders should give those a short life |
| A holder widens its authority | Each link can only narrow the command and must lie in its time. The policies of all links must hold for the request |
| A grant is used on another PDS | The Invocation names the PDS, the root's policy fixes it, and it must be the PDS of the stored grant |
| A policy holds for a field that has no effect | A request with a field that its method does not use is refused, so the policies see exactly what the method acts on |
| A request is altered or repeated | The Invocation repeats the command and the whole input, lives for minutes, and is accepted once across all nodes |
| Two readings of one token | Only the canonical encoding and canonical signatures are accepted. Fields, algorithms, policy operators and selectors that Entryway does not interpret refuse the request; none is ignored |
| A small request that costs much | The size, before and after decompression, the depth, the number of tokens and the number of policy statements are limited |
| A key is replaced | Every grant that the old key signed is refused. See [Replace the UCAN signing key](deployment.md#replace-the-ucan-signing-key) |

The key is separated from the rest of the configuration when the process starts, and only the root signer holds it. It is never logged. Its public `did:key` is part of the configuration fingerprint.

### Departure and inventory limits

Normal departure uses standard PLC confirmation, signing, and publication: a valid destination key set can replace former host authority without separate operator approval or matching source and destination emails. However, a user can leave without a refusing operator only if they independently control or can authorize a valid PLC rotation key—the operator's offline key does not provide that independence. Likewise, PLC identity control cannot restore unavailable repository or blob data; source availability or an external backup remains separate.

Legacy fixture inventory retains four-purpose validation and fixture-derived provenance. Directory observations accept account-mode inventories with any protocol-valid ordered rotation list and unknown custodians because public keys alone never prove who holds private keys. Configured public references and unknown directory-observed custody stay distinct assertions; for departure settlement specifically, Entryway uses exclusion-based user-key attribution against its configured current and historical managed keys (`HISTORICAL_PLC_ROTATION_KEY_DIDS` / `HISTORICAL_PLC_RECOVERY_KEY_DIDS`), genesis keys, and custody inventory, so operators must list any retired post-genesis managed key in configuration. Production key-management tooling, retention periods, and provisioning runbooks are outside this policy.

### Recovery without Entryway and data-availability limits

Recovery without an available or cooperating Entryway proves **DID control** in the PLC directory alone. A valid PLC update repoints `#atproto_pds` to an independent destination and replaces `#atproto`. That update drops any former `#atproto_kem` key (or installs the destination's `#atproto_kem`) and rotates out former managed keys.

The following custody boundaries apply when recovering a DID without Entryway:

- **Independent user recovery.** Adding `recoveryKey` at registration or via `requestPlcOperationSignature`, `signPlcOperation`, and `submitPlcOperation` places the user key at index 0. That key updates the DID while Entryway is stopped and nullifies competing hot-key operations within PLC's 72-hour recovery window.
- **Operator offline recovery is not user independence.** Keeping `plcRecoveryKeyDid` private material outside Entryway configuration and environment lets the operator recover DID control when Entryway stops. That operator key never protects against a refusing operator and cannot override a user key at index 0.
- **Unsupported account conditions.** Entryway-independent recovery fails under the following account conditions:
  - **No user recovery key (`[offline, hot]`).** Accounts without a user recovery key cannot recover while Entryway is offline or resist a refusing operator.
  - **Lost key, expired window, or tombstoned DID.** Recovery requires the private user key, must supersede lower-priority operations within 72 hours, and cannot update tombstoned DIDs.
- **Missing-data inventory.** Reclaiming DID control does not restore hosted repository or blob data. Without a reachable source PDS or external Content Addressable aRchive (CAR) and blob backups, recovery omits the following data:
  - **Repository records and commits.** Recovery omits all AT Protocol records missing from an external CAR backup.
  - **Repository blobs.** Recovery omits media and binary blobs referenced by records without an external blob backup.
  - **Unpublished or post-backup writes.** Recovery omits source-PDS writes made after the last external export.
  - **AppView preferences and external state.** Preferences live outside Entryway and the PDS repository.
  - **Spaces (permissioned data) without external backups.** PLC recovery proves DID control only and updates `#atproto_pds` and `#atproto_kem`; it cannot extract Space data from an unavailable or refusing PDS. Prior external exports of authority Space metadata (`com.atproto.space.exportSpaceMeta` STAR), Space repositories (`com.atproto.space.getRepo` STAR), and per-Space blobs (`com.atproto.space.listBlobs` and `com.atproto.space.getBlob` bytes) can be restored onto the destination PDS in order (`importSpaceMeta` -> `space.importRepo` -> `repo.uploadBlob`) with the destination's `#atproto_kem` published in PLC. Recovery permanently omits post-backup Space writes and membership changes, notification subscriptions (`space_notify_registration`, which members must re-register), and deleted-Space tombstones. When the old PDS is offline or refusing, an authority cannot recover unexported Space metadata, member lists, or authority repo commits, while a member loses unexported local writer commits and must re-sync from a reachable authority PDS after publishing the new `#atproto_kem`; if the old PDS is still reachable and accepts read credentials before lockout, the holder can export STAR archives and blobs before cutting over.

## Scheduled deletion

A user can delete the account at a later date instead of at once. The account is deactivated when the date is saved and deleted after it, with its repository and blobs; the DID history remains.

- **Where.** In account settings, under **Account status and deletion**, **Delete later**. The user chooses 7, 30 or 90 days and types the account's handle. Entryway mails a code to the primary email. The user enters the code and, if the account has a main password, the password. Only then is the account deactivated, connected apps signed out, app passwords deleted and the date saved. Reactivating the account does not restore the app passwords; the user creates new ones. The date is shown in account settings and on the confirmation page.
- **Tokens.** Deactivation with a token does not end the browser sign-in at Entryway (see [session scope](#explicit-browser-bindings-and-account-console-selection)). `deactivateAccount` with `deleteAfter` answers `400 InvalidRequest` for every session and token that may deactivate the account (a main-password session, an OAuth token, a service token) and changes nothing. The message names account settings. Deactivation without `deleteAfter` is unchanged.
- **Cancelling and repeating.** Reactivating the account cancels the deletion, whether the user or an administrator does it. An administrator cannot schedule a deletion. Deactivating it again does not change the date. A new code changes nothing until it is entered; then its date replaces the old one.
- **Takedown and moves.** A takedown holds a saved date back until it is reversed, and refuses a new one. An unfinished move refuses it with `409 MigrationPending`.
- **Unconfirmed email.** A user whose imported account has an unconfirmed email first uses `/recover/email`, then signs in and schedules the deletion. Without a main password an operator is needed.
- **Known limit.** If the PDS cannot be reached while a date is being saved, the account cannot be reactivated until an operator recovers it, and a date that has passed by then is deleted on the next pass.
- **Dates saved before this release stay valid.** They were scheduled with a main-password session, an OAuth token or a service token from a PDS, and reactivation still cancels them. A completed move to another PDS removes a date, and so does reactivation. The query lists every scheduled deletion, old and new, and cannot tell them apart; run it before the upgrade to see only the old ones (SQLite and PostgreSQL):

  ```sql
  SELECT did, handle, data FROM accounts WHERE status = 'deactivated' AND data LIKE '%"deleteAfter"%';
  ```

  The date is the `deleteAfter` value in `data`. To hold one back while asking its user, take the account down.

## Account takedown

Behind an entryway the PDS hands sign-in, refresh and account management to Entryway but keeps its own takedown flag, so Entryway keeps the state as well. An operator applies or reverses an account takedown with the stock `com.atproto.admin.updateSubjectStatus` (admin Basic credentials or a [delegated key](pds-registry.md#delegated-admin-keys) for the account's PDS; `getSubjectStatus` reads it), with `org.hypercerts.entryway.admin.setAccountTakedown`, or on the account's page under **Accounts** in the admin console. There are no reports, labels, appeals, suspensions or reasons shown to users. For single records and blobs, see [Takedown of a record or a blob](#takedown-of-a-record-or-a-blob).

- **State.** `accounts.takedown_ref` is null or text, beside the status, so a reversal returns the account to active or deactivated. `takedown_sync_pending` says the PDS has not confirmed the current state. Only `setTakedown` and `confirmTakedown` in account storage write the two columns; `listPendingTakedowns` and the account readers only read them. They never enter the account payload, so a long operation that read a row before the takedown and saves it afterwards cannot erase it (`hosting_generation` works the same way).
- **Order.** Entryway applies its own state first, in one transaction with revoking every session and token of the account; the PDS follows. When a PDS operator or a delegated key takes the account down, the person's browser sign-in at Entryway stays, but it does not open the account: a taken-down DID is refused after the session is checked. A reversal uses the same order. A takedown therefore holds while the PDS is down, and after a reversal a PDS that lags only refuses for longer.
- **Who can reverse it.** Every fleet administrator, and every [PDS operator](pds-registry.md#roles) of the account's PDS. An operator can reverse a takedown that a fleet administrator applied, and the audit record names the operator. An operator, or a delegated key, can also take down the account of a fleet administrator on their PDS; see [Roles](pds-registry.md#roles). To keep an account closed against the operator of its PDS, revoke the grant to that PDS as well.
- **During a move.** The takedown state goes with the account to the destination. While an unfinished move takes the account to a PDS that an operator does not hold, that operator, or a delegated key for the account's PDS, can neither take the account down nor reverse a takedown: the answer is `409 MigrationPending`. Fleet administrators, and operators who hold both PDSes, can do both at any time.
- **Telling the PDS.** The call is an absolute write followed by a read that must match. It is not an external attempt, so a lost reply never leaves the account locked for operator recovery. A worker repeats it until the PDS confirms, skipping an account for five minutes on this node after a failure of the PDS. A takedown set during a move waits for it without that pause and reaches the PDS on the first pass after the move ends. The XRPC method answers `503 PdsTakedownPending` while the PDS has not confirmed; repeating the request is safe.
- **Audit record.** `security:events`, type `admin-takedown` or `admin-takedown-reversed`, with the DID, the administrator's DID and role, the reference and the time. It is written in the transaction that changes the state, so a repeat that changes nothing leaves no record.
- **Known limit: deletion.** A takedown does not stop a deletion that has started. A confirmed deletion, and a scheduled deletion that has started, finish despite the takedown, including one being retried after a PDS failure; only a scheduled deletion that has not started waits until the takedown is reversed.
- **Who can be taken down.** Only an `active` or `deactivated` account; an arrival in progress must finish or be cancelled first. Any account except a deleted one can be released.
- **Departure and return.** A takedown survives a departure. A taken-down departed DID cannot start a return (`AccountTakedown`) until the takedown is reversed.
- **Import and export.** The PDS export marks a taken-down account with `takenDown: true` and omits the field otherwise, so exports of a PDS without takedowns keep their digest. Import keeps the account taken down without telling the PDS and verifies live that both sides agree. See [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds).

What a taken-down account can do at Entryway:

| Action | Result |
| --- | --- |
| Email code sign-in, OAuth, consent, remembered device | Refused after the code is verified, with a page that says the account has been taken down. No browser session. |
| Account console, all pages and actions | Refused with the same page, 403 |
| `createSession` with the main password | 401 `AccountTakedown`; with `allowTakendown: true`, a session with scope `com.atproto.takendown` that lives two hours |
| `createSession` with an app password | Refused like a wrong password |
| `refreshSession` | 401 `AccountTakedown`, or `ExpiredToken` for a revoked family |
| App passwords, handle change, email change, recovery by backup email, managed move, activation | Refused, 401 `AccountTakedown` |
| Deletion by an operator | Allowed |
| Requesting or confirming deletion | Refused. A scheduled deletion that has not started waits until the takedown is reversed. A deletion already confirmed, or one that has started, finishes. |
| Password reset by email | Allowed, as on the PDS, so the user can still open the limited takendown session, for example to export the repository |
| `requestPlcOperationSignature`, `signPlcOperation`, `deactivateAccount` | Allowed |
| Operator mail (`com.atproto.admin.sendEmail`) | Delivered, as on the PDS, when the PDS forwards it with a service token; a user credential, including the limited takendown session, is refused. A deleted or departed recipient is not found. |
| Moving to another PDS with a standard tool | Not possible while taken down: the stock PDS refuses the service token its `createAccount` needs (`getServiceAuth`, 400 `InvalidRequest`). An operator reverses the takedown first, or the user holds their own means. The repository export stays available. |
| Handle resolution at Entryway | Not found |
| Host drain | Not moved, `DrainAccountIneligible`, like a deactivated account |
| An administrator's [move of one account](pds-registry.md#move-one-account-to-another-host) | Refused, 409 `AccountUnavailable`, like a deactivated account |
| PLC key rotation after an import | Continues, so that signing a move away works |
| Spaces KEM backfill | Parked while taken down; resumes automatically when the takedown is reversed on an active account |

The takendown session opens exactly the three allowed methods at Entryway, and stock PDS 0.7.1 accepts the token for repository export and for the five Space export routes (`com.atproto.space.listSpaces`, `com.atproto.space.exportSpaceMeta`, `com.atproto.space.getRepo`, `com.atproto.space.listBlobs`, and `com.atproto.space.getBlob`); it does not accept it for the service token a move to another PDS needs, which is the PDS's own rule and not changed here. Every new way to sign in or change an account must check `isTakenDown`.

### Takedown of a record or a blob

An administrator, or a delegated key with `moderation`, takes down or restores one record or one blob with the stock `com.atproto.admin.updateSubjectStatus`, and reads its status with `getSubjectStatus`. The console has no page for it.

- **The PDS alone keeps the state.** Entryway checks who asks, then sends the request to the account's PDS with the PDS admin password that it stores. It stores no state of its own, only an audit record. A record or blob that was taken down on the PDS directly has the same status here.
- **Order.** One transaction checks the key and the account's PDS and writes the audit record. Entryway asks the PDS after that. So a request whose answer is lost still has its record, and a key that was revoked before reaches no PDS. A key that is revoked later does not stop the one request that is under way.
- **Confirmation.** The call is an absolute write followed by a read that must match. It is not an [external attempt](shared-operations.md#external-attempts-and-upstream-fencing-limits), and no worker repeats it. After `503 UpstreamUnavailable`, also when the PDS limits how often it is asked, or `502 AccountUnavailable` the change can be in force or not: repeat it, or read the status.
- **A reference that was set on the PDS directly** is shown up to 256 characters, the most that Entryway accepts.
- **No saved connection.** `409 AccountUnavailable` when Entryway cannot use its saved connection to the PDS.
- **No `takedown` in the request.** `400 InvalidRequest`. The stock PDS answers `200` and changes nothing.
- **What is not there.** `400 NotFound` when the PDS does not have the record or blob. The stock PDS answers `200` in that case.
- **Audit record.** `security:events`, type `admin-content-takedown`, for a takedown and for a restore, which `applied` tells apart. It holds `subjectType` (`record` or `blob`), the `uri` of a record, the `cid`, the reference, and who asked. Every request that passes the check leaves one, also a repeat.
- **A record, whatever its version.** The PDS takes a record down by its URI and does not compare the `cid`.
- **Spaces.** Records in a Space cannot be taken down. The PDS refuses it, and so does Entryway.

**A move does not carry these takedowns.** The import on the destination knows nothing of them:

- **A record** that was taken down is public again on the destination. Take it down again after the move.
- **A blob** that is taken down cannot be copied, because the source lists it but does not hand it out. So every new move, whether the owner, an administrator or a drain starts it, is refused with `409 MigrationBlobsUnavailable`, and nothing is changed. The owner is refused before the code is mailed, and again before it is used up, so the same code works once the blob is restored, until it expires. Restore the blob, move the account, and take the blob down again on the destination. While a move is unfinished, Entryway refuses the takedown of a blob of the account with `409 MigrationPending`; a restore stays allowed.
- **What Entryway does not prevent.** Two faults show only while the move copies: a blob that was taken down on the PDS directly after the check, and a blob whose file is gone from the storage of the PDS, which still reports it as present. The move then stays at `source-frozen` with the error `InvalidRequest`, and the account stays deactivated. Restore the blob, or put its file back into the storage; Entryway then goes on by itself. A move that has come this far cannot be cancelled, so repair a storage that has lost files before you move its accounts.

### Repository reads by an administrator

A PDS shows its own administrator the content of every account, also of one that is taken down or deactivated, and also what is not public. Entryway passes these reads on, for the shared admin password and for a delegated key with `read`: eight methods of `com.atproto.sync` and seven of `com.atproto.space`, listed under [Read repositories](pds-registry.md#read-repositories).

- **The caller never holds the PDS admin password.** Entryway replaces the caller's credential with the stored one and sends no other header of the caller.
- **The answer is content that Entryway does not vouch for.** Whoever runs the PDS chooses its bytes and its media type. Entryway copies only a valid `Content-Type` and, for `HEAD`, the size, follows no redirect, and adds `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Content-Disposition: attachment` and `Cache-Control: private, no-store`. So a browser neither shows nor stores it as a page of Entryway's origin.
- **Nothing is kept.** The answer is passed on as it arrives and is neither stored nor logged. A log line names who read, the method and the PDS, and not the account.

**During a move**, both kinds of request go to the one PDS that Entryway's record of the account names. That is the source until the move is complete, and the destination from then on. Entryway never asks both. A takedown that reaches the source during the move, or in the moment in which it completes, changes only the copy that stays behind.

## Account deletion by an operator

An operator deletes an account **at Entryway**, in one of three ways: the **Delete account** form on the account's page in the admin console, `org.hypercerts.entryway.admin.deleteAccount`, or the stock `com.atproto.admin.deleteAccount` with Entryway's admin Basic credentials (`admin:<ADMIN_PASSWORD>`, or a [delegated key](pds-registry.md#delegated-admin-keys) for the account's PDS). All three run the same operation. **Never call the stock method on the PDS**, and do not use tools that do: the PDS does not tell Entryway, so the user can still sign in and the handle still resolves. If that has happened, call Entryway for the same DID.

Deletion cannot be undone. A takedown can be undone.

Every listed administrator can delete an account from its page, and so can a PDS operator for the accounts on their PDSes that have no role in the console. The form therefore asks for a confirmation: it names the account's handle, DID and PDS, and the administrator types the handle, or the DID when the account has no valid handle. Entryway checks the typed value and the session's CSRF token before it deletes anything. Both methods ask for no confirmation.

The answers below are those of the two methods; the page shows the same refusals as text.

| Account | Answer |
| --- | --- |
| Active or deactivated, with or without a takedown or a scheduled deletion | 200 `{}` |
| Already deleted (a repeat) | 200 `{}`, with no second call to the PDS and no second audit record |
| Deleted directly on the PDS but still active here | 200 `{}`; this repairs the difference. A PDS with S3 blob storage answers an error for a missing account instead, so the answer is 503 `PdsDeletionPending`; approve recovery with `observe`, which finds the account gone and finishes the deletion. |
| Unknown DID, or one that has departed (its old copy stays) | 404 `AccountNotFound` |
| Unfinished move or incoming arrival | 409 `MigrationPending` |
| Account not set up yet | 409 `AccountUnavailable` |
| Unresolved departure hold | 409 `DepartureHeld` |
| Another operation on the account is pending or running | 409 `OperationPending` |
| The PDS failed or did not answer | 503 `PdsDeletionPending` |
| The same call again before recovery | 409 `OperationRecoveryRequired` |
| Missing or wrong credential, including a PDS admin password or a service token | 401 `AuthRequired` |
| A PDS operator or a delegated key names an account that is not on one of their PDSes, or a DID that does not exist | 403 `Forbidden` |
| A PDS operator or a delegated key names an account that has a [role in the admin console](pds-registry.md#roles), the operator's own included | 403 `Forbidden` |
| `did` missing or malformed | 400 `InvalidRequest` |

A refusal changes nothing. An account with an unresolved departure hold is refused because the copy at Entryway may be the only complete one; no tool clears a hold yet, so such an account can only be taken down, or deleted by its owner. If a DID may already have moved away, first run `org.hypercerts.entryway.admin.reconcile` with that `did`: a verified departure then answers 404 and the old copy is kept.

- **What stays.** The PLC record and its keys, the reserved handle and primary email, and the DID, which cannot return here. The audit records of administrators' changes stay, and so does the entry that [invites are disabled](pds-registry.md#stock-methods-for-invite-codes) for the account, each with the note that was given; `enableAccountInvites` still removes the entry. Backup and pending email addresses are released. The same holds when users delete their own account.
- **After `503 PdsDeletionPending`.** Every session is already ended, unless the call joined a deletion that had already started, such as a scheduled one. When a PDS operator or a delegated key deleted the account, the person's browser sign-in at Entryway is not ended. The user can sign in again until the deletion finishes. To close the account at once, take it down first.
- **Recovery.** Deletion is the same operation as the user's own, so it uses the same recovery; see [Supported operator recovery](shared-operations.md#supported-operator-recovery). If the status answers `no-uncertain-attempt`, no request reached the PDS: repeat the call, or wait for the worker, which finishes any authorized deletion every 30 seconds.
- **Audit record.** `security:events`, type `admin-delete`, with the DID, the administrator's DID and role, the operation ID and the time. The administrator's DID is `null` when the shared `ADMIN_PASSWORD` was used, because it names no person. A deletion that has already started, whether the owner confirmed it or its schedule fell due, is joined without an operator record, and a call that meets one the PDS has not confirmed changes nothing until recovery is approved.

## Migration and whole-PDS joining

The following table contrasts the four account-movement scenarios Entryway supports or targets.

| Case | Stable state | Changing state | Required behavior |
| --- | --- | --- | --- |
| Individual external account into Entryway | DID and user data | Login binding, host, and permitted PLC authority | Public protocol operations and normal credentials; no operator database edits or private fixture APIs |
| PDS A to PDS B within Entryway | DID, account binding, and Entryway relationship | Placement, repository key reference, and hosting endpoint | Resumable move with record and blob integrity and working client access. Authorized by the owner's emailed proof, by a drain run, or by an administrator for [one account](pds-registry.md#move-one-account-to-another-host) |
| Individual account leaving Entryway | DID and user data | Host and permitted PLC authority | Valid destination keys may replace former host authority through standard PLC operations |
| Whole existing PDS joining Entryway | DIDs, hosted data, and valid existing PLC rotation authority | Entryway integration and login associations | Import established DID and email associations, including multiple DIDs for one email; do not merge accounts |

For individual migration, standard PLC confirmation, signature, and publication authorize the DID transition. Source and destination emails may differ: destination email verification establishes only the new login binding and adds no bespoke DID-ownership proof. Neither email equality nor email matching substitutes for PLC authorization, and standard endpoint authentication, service-auth credentials, scopes, and audiences still apply.

Whole-PDS joining for an existing stock PDS (`onboardingMode: "existing-stock"`) imports established DID-to-email associations from the joining PDS (see [Account identity and ownership](#account-identity-and-ownership)) without moving repositories to a new host or matching accounts by email:

- **Export, live verification, and atomic batch import.** Operators export accounts via `scripts/export-pds-accounts.mjs` (capturing `manifestDigest` and account count for every account, whatever its state), attest and associate the host in `importState: "pending"` (blocking `activateAuthority` with `409 AuthorityPhaseImportPending` until import finishes), and stream batches through `scripts/import-pds-accounts.mjs` (`startPdsImport`, `importPdsAccountBatch`, `completePdsImport`). Each batch is verified live against the PDS via `com.atproto.admin.getAccountInfos` and committed atomically across `accounts`, `email_claims`, `handle_claims`, `account_bindings`, and legacy credential tables.
- **Confirmed versus unconfirmed email binding rules.** Confirmed PDS emails (`emailConfirmedAt` non-null) bind automatically to `account_bindings` for browser Email OTP login, preserving shared-email multi-DID selection in the account chooser. Unconfirmed PDS emails (`emailConfirmedAt: null`) are imported into `accounts` and `email_claims` without creating `account_bindings` by default (`trustUnconfirmedEmails: false`), so Email OTP sign-in denies takeover (`409` "Account requires repair"); users with an imported main password set the address at `/recover/email`. The page asks for the handle or DID and the main password, mails a code to the address, and changes or confirms it only when that code is entered in the same browser. A changed address ends the account's sessions and app passwords and binds browser login. Attempts count toward the limits of `createSession`. No token can make this change: for an unconfirmed email `requestEmailUpdate`, `updateEmail` and the completion of a change answer `400 InvalidRequest` with the page's address, whether a PDS or the account's own session sends them. Confirming the address on file with a code mailed to it through `requestEmailConfirmation` and `confirmEmail` remains possible, also through a PDS. This page relies on the main password alone. An app that signs in through a PDS gives that PDS the password, so a user who signed in to an app through a PDS they no longer trust should change their password in account settings. Operators may explicitly opt in with `trustUnconfirmedEmails: true` to bind unconfirmed accounts on import.
- **Opt-in legacy password and app-password import.** Exporting a stopped PDS SQLite snapshot with `--include-passwords` and `--include-app-passwords` imports `atproto-scrypt-v1` main passwords (rehashed transparently to Better Auth scrypt on first `createSession`; Better Auth NFKC-normalizes passwords before hashing, so after the rehash any Unicode-equivalent form of the password is accepted) and `atproto-app-scrypt-v1` base32 app passwords (`com.atproto.appPass` / `com.atproto.appPassPrivileged` scope, revocable via `revokeAppPassword`). Pre-existing PDS refresh sessions are not exported and expire at cutover.
- **PLC rotation-key and departure-hold boundaries.** Import itself changes no PLC key. The PLC key rotation that follows uses the PDS's rotation key, which the operator provides on the server and names by reference before the import completes; it adds Entryway's recovery key and hot key after the existing keys of every imported `did:plc` and then deletes its stored copy of the key; it removes no existing key. Until an account is rotated, Entryway-signed PLC operations (`updateHandle`, `signPlcOperation`) fail closed for it. Because imported accounts still lack an Entryway genesis custody baseline, any later independent departure lands in `account_departure_holds` for operator reconciliation (held accounts are excluded from drains and block host retirement until reconciled) rather than settling automatically in `account_departures`. For the full operator runbook, see [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds).

Migration compliance is measured against public protocol endpoints and normal credentials rather than any specific tool or version; tool versions are recorded only for reproducibility.

### Public incoming pathway

[How incoming account migration works](incoming-migration.md) specifies the client-driven incoming flow for an unchanged PDS behind Entryway:

- **Proof separation and cutover order.** Browser OTP establishes destination arrival authorization separately from configurable invite codes and source DID proof. On a staged destination, the source stays canonical during import and a single source signature authorizes the final endpoint, installed repository key, and approved rotation list (see [Stage the transfer before moving the DID](incoming-migration.md#stage-the-transfer-before-moving-the-did)). On the default stock path, Entryway publishes a source-signed authority handoff, signs the destination operation supplied to stock creation (which publishes early cutover and creates the account active), and then deactivates the account before client imports; this exposure window is explicit rather than atomic inactive creation.
- **Pre-transfer user binding.** Entryway binds the saved verified user atomically after confirmed backend provisioning and deactivation, before data transfer, so the client can obtain destination credentials. A bound migration-pending account remains inactive and cannot bypass guarded activation or ordinary access checks. This differs from the synthetic fixture's post-transfer binding and leaves signup activation unchanged.
- **Mounted routes and custody facts.** The incoming routes are mounted (see [Mounted surfaces and pending guard](incoming-migration.md#mounted-surfaces-and-pending-guard)), while public qualification remains open. In mounted code, a source service JWT proves control of the source key for a single method and never grants hosted authority; a pending DID has no hosted account for it to act on; the saved user comes strictly from the arrival and its browser proof, never from email alone; and the arrival code is shown once and stored only as a hash.
- **Client-managed transfer responsibility.** The client owns record and blob transfer, verifying its chosen transferred state, and requesting activation (see [Repository and blob transfer](incoming-migration.md#repository-and-blob-transfer)). Concurrent or later source writes and unavailable blobs may be absent. Counts, zero missing blobs, and completion flags are client diagnostics and intent, never source ownership or completeness proof. On every pending activation path, Entryway still verifies authorized intent, canonical PLC endpoint, key, rotation custody, and handle, expected placement, saved-user binding, backend state, and durable operation ownership. Uncertain writes retain isolation and drain recovery plus idempotent journals. Source deactivation happens after confirmed destination activation as a client action.
- **Limits.** Neither early cutover on stock backends nor the five-minute access-JWT revocation gap changes under this contract; credential lifecycle, public integration, and runtime qualification remain open. No specific external tool is mandatory or assumed compatible. Arrival-code expiry does not release uncertain operations or reverse published custody, and the design performs no automatic destructive cleanup or source deletion.

### Synthetic external fixture behavior

The following diagram documents the existing synthetic external-import choreography used in deterministic tests. Each checkpoint records observed state rather than merely sending an HTTP request; this private fixture does not prove public-protocol migration compliance.

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryTextColor":"#172B4D","lineColor":"#45556C","edgeLabelBackground":"#FFFFFF","fontFamily":"Arial"},"flowchart":{"nodeSpacing":35,"rankSpacing":45,"curve":"linear"}}}%%
flowchart LR
  owner["Verify destination owner<br/>Reserve DID and destination"]
  snapshot["Freeze synthetic source<br/>Capture CAR and blobs"]
  handoff["Publish authority handoff<br/>Keep source host in DID document"]
  create["Journal move and create target<br/>PDS publishes PLC change"]
  freeze["Deactivate target<br/>Separate administrative call"]
  importData["Import and verify data<br/>Check commit and blob integrity"]
  bind["Bind account and activate target<br/>Observe final state"]
  retained["Retain inactive source<br/>Complete operation history"]
  owner -->|"Verified owner and source evidence"| snapshot
  snapshot -->|"Durable payload and digests"| handoff
  handoff -->|"Entryway authority observed"| create
  create -->|"Target creation observed"| freeze
  freeze -->|"Target inactive"| importData
  importData -->|"Integrity verified"| bind
  bind -->|"Target active and binding committed"| retained
  classDef blue fill:#DBEAFE,stroke:#315582,color:#172B4D,stroke-width:2px;
  classDef mint fill:#DCFCE7,stroke:#32694D,color:#172B4D,stroke-width:2px;
  classDef peach fill:#FFEDD5,stroke:#8A5A2B,color:#172B4D,stroke-width:2px;
  classDef violet fill:#EDE9FE,stroke:#65538A,color:#172B4D,stroke-width:2px;
  class owner blue;
  class snapshot,importData,retained mint;
  class create,freeze peach;
  class handoff,bind violet;
```

Operators recovering a synthetic external import must note that the first-target-dispatch eligibility check runs **after** the source authority handoff. If the reserved host becomes ineligible before that dispatch, placement is refused and the workflow stays at `authority-handed-off`. Re-enabling the host does not resume the refused reservation, and starting another workflow for that DID is also refused; no automatic replacement destination or recovery exists for this state, and this limit adds no drain restriction or cleanup policy. Target creation on stock PDS is not atomically inactive, so public identity can change before repository import without proposing any PDS modification.

### Spaces in managed moves

Entryway-run managed moves carry active Spaces data between managed hosts alongside public repository records and blobs:

- **Authority Spaces.** Entryway exports and imports Space metadata (`com.atproto.space.exportSpaceMeta` to `com.atproto.space.importSpaceMeta`), copies the Space repository (`com.atproto.space.getRepo` to `com.atproto.space.importRepo`), and uploads per-Space blobs (`com.atproto.space.listBlobs` and `com.atproto.space.getBlob` to `com.atproto.repo.uploadBlob` after `space.importRepo` completes so Space-only blobs persist).
- **Member Spaces.** Entryway copies the member Space repository (`space.getRepo` to `space.importRepo`, skipping metadata and absent `repoRev`) and per-Space blobs. After destination activation, Entryway requests a `serviceAuth` JWT from the destination PDS and sends a best-effort `com.atproto.space.notifyRepoUpdate` to the remote authority PDS; an unreachable or failing remote authority PDS is logged as a structured warning without failing or rolling back the completed move.
- **Pre-freeze refusals.** Before deactivating the source or signing a PLC change, Entryway fails closed when Spaces cannot be carried: `SpacesMigrationUnsupported` (HTTP 409) when an account with active Spaces targets a host without Spaces or `#atproto_kem` support, `SpacesMigrationLimitExceeded` (HTTP 413) when configured Space, blob, or byte limits are exceeded, and `SpacesRetainedDivergence` (HTTP 409) when a retained return destination holds an active Space absent from the current source.
- **Deleted-Space tombstones.** Stock `@atproto/pds` `0.7.1`'s `com.atproto.space.listSpaces` excludes deleted Spaces (`deletedAt != null`), so deleted-Space tombstones are not carried across moves.

An administrator can [read](#repository-reads-by-an-administrator) what a PDS holds of a Space without Entryway storing or changing Space content outside an active move's snapshot.

### Retained source after public departure

The following rules define the approved target policy for an account's source state after public migration. Entryway implements departure storage, credential cutoff, atomic settlement, cooperative verification, and persisted departure holds. For current behavior and differences from target policy, see [What is implemented](#what-is-implemented).

- **Verified departure criteria.** A departure is verified only when two independent conditions hold. First, a validated canonical PLC update points away from the managed host with approved replacement custody. Second, the source PDS is independently observed as deactivated. Either fact alone indicates a partial move and is held for operator reconciliation.
- **Immediate credential revocation.** Once departure is verified, all old credentials are revoked immediately with no grace window. Revoked credentials include browser sessions, OTPs, app passwords, legacy access and refresh tokens, and OAuth Demonstrating Proof of Possession (DPoP) access and refresh tokens. Metadata and session reads return HTTP 200 with `active: false`. Side effects (write, sign, activate, app-password issuance, and OTP reclaim) are refused, and old credentials never reactivate the source.
- **Reserved handle and email claims.** Handle and email claims stay reserved for the same DID and are not released to other accounts. A returning DID reclaims them only through the supported [public return](#what-is-implemented) path. A matching inactive same-DID row is history, never authority.
- **Data retention and explicit erasure.** Repository data, blobs, and backups are kept by default, and retained deactivated source copies also retain any Spaces metadata, Space repositories, and Space blobs held on that PDS until explicit operator erasure. Erasure requires an operator-authorized procedure with explicit per-DID authority when no move, retry, return, or conflicting hold is unresolved. The operator must explicitly acknowledge which copies will be lost. There is no automatic deletion, timer, or auto-purge of shared bytes.
- **Indefinite hold on partial moves.** Partial or uncertain moves stay held indefinitely for operator reconciliation. Entryway never automatically retries, completes, or reverts them.
- **AppView preferences excluded.** Preferences are AppView state outside this policy. Departure verification must not require, fabricate, bypass, or claim preferences transfer. A client warning about skipped preferences is expected behavior.
- **Staged return path.** The adopted incoming and return path uses staged deferred cutover, superseding early PLC cutover for public return. The destination account is created deactivated while the DID still points at the source with its original rotation keys. After the client transfers and verifies data, one source-signed PLC operation moves the DID and retires only explicitly selected keys. For details, see [Stage the transfer before moving the DID](incoming-migration.md#stage-the-transfer-before-moving-the-did). The reference PDS includes [upstream PDS PR #5831](https://github.com/bluesky-social/atproto/pull/5831), so the sandbox runs this path on its one recorded image.

#### What is implemented

The database, verification, and reconciliation layers implement departure storage, credential cutoff, and atomic single-host settlement. They also enforce persisted holds, host-drain exclusion, and staged public return.

- **Storage.** Accounts track an internal `departed` status and a `hosting_generation` counter that advances on each settled host change. Generic account writes cannot create or modify a `departed` row.
  - Settled departures write one receipt per DID and generation in `account_departures`, discriminated by `custody_kind` (`cooperative-plc-sign` or `user-key-signed`).
  - SQL `CHECK` constraints enforce mutual exclusivity between cooperative signing references (`signing_operation_id`, `signing_event_id`, `pre_sign_observation_id`) and the verified `signer_key` on `user-key-signed` receipts.
  - Non-qualifying or partial departures persist one hold per DID and generation in `account_departure_holds` without changing `accounts.status`.
- **Settlement and verification.** Verification brackets a pinned `com.atproto.admin.getAccountInfo` read against the source PDS (`internalUrl`) with two PLC audit reads outside the commit transaction. The settlement adapter re-validates that projection against local authority and commits the observation, `departed` status, cutoff, and receipt atomically.
  - A departure qualifies for settlement only for single-host registered accounts (`hosting_generation = 1`) when all four core checks hold:
    - The verifier observes the source PDS as deactivated and the PLC head stays unchanged across the bracket.
    - Either Entryway signed the move (`cooperative-plc-sign`) or an attributed user rotation key cryptographically signed it (`user-key-signed`).
    - Post-move operations retain no managed rotation key and no pre-move verification method key (repository, `#atproto_kem`, or custom) in any role.
    - Post-move operations name no endpoint belonging to an associated host in the managed fleet.
- **Exclusion-based key attribution.** Entryway builds its managed-key set from current keys, historical keys, genesis keys, and custody inventory.
  - Configure retired managed keys with `historicalPlcRotationKeyDids` (`HISTORICAL_PLC_ROTATION_KEY_DIDS`) and `historicalPlcRecoveryKeyDids` (`HISTORICAL_PLC_RECOVERY_KEY_DIDS`).
  - Any active pre-move rotation key outside managed keys and pre-move verification methods qualifies as a user rotation key.
  - Cooperative and user-key-signed departures may retain attributed user rotation keys in post-move `rotationKeys`, never in post-move verification methods.
  - Moves signed with an operator offline key or a known managed hot key without an Entryway signing record never settle as `user-key-signed` and persist a hold instead. Retired post-genesis managed hot keys must be listed in `HISTORICAL_PLC_ROTATION_KEY_DIDS` so they are excluded from user-key attribution.
- **Detection triggers.** Entryway detects silent departures without fleet-wide PLC polling:
  - **Operator on-demand.** `observeDeparture(did)` verifies both cooperative and user-key-signed departures for any nominated DID.
  - **Host-drain pre-check.** The drain worker runs a bounded per-account departure check before starting an unstarted drain move. Silently departed or held accounts cancel out of the drain before migration runs.
  - **Opportunistic auth-path check.** Authenticated protocol requests, and service tokens refused because the DID left the fleet (except for `submitPlcOperation`), trigger a non-blocking, per-DID debounced check. Ordinary active accounts and transient PLC outages acquire no locks, write no operations, and never block authentication.
  - **Cooperative reconciliation.** Every 30 seconds, the reconciliation worker (and `POST /xrpc/org.hypercerts.entryway.admin.reconcile` without a body) checks each account whose departure Entryway signed and that has neither a receipt nor a hold.
  - **In-flight moves.** A move whose PLC update already points away while the source PDS is not yet deactivated is the normal state between a tool's PLC submission and its source deactivation. Reconciliation reports it as `deferred` and checks again on the next pass while the directory's `createdAt` for the move is within 15 minutes of Entryway's database clock; after that, or for a move dated further ahead, it holds the account with `source-pds-not-deactivated`. The drain pre-check and the auth-path check defer this state without a time limit, and also defer a PLC head that changes during verification and a source deactivated before any PLC move; reconciliation and operator `observeDeparture(did)` (`POST /xrpc/org.hypercerts.entryway.admin.reconcile` with `{ "did": "<did>" }`) hold those.
- **Service tokens after a move.** A PDS signs its calls to Entryway with the account's repository key. Entryway accepts such a token only while the DID document names an associated host that is not retired; it may be another host than the account's, because a managed move changes the document first. Once the document names any other PDS, or none, every account method answers `401 InvalidToken`, also while the departure is held. The one exception is `deactivateAccount`, which finishes a move. Once the departure is recorded, every method, `deactivateAccount` included, answers `401 AccountNotFound`. A refused token starts the opportunistic departure check, except for `submitPlcOperation`. No token can schedule a deletion; see [Scheduled deletion](#scheduled-deletion). Deactivation without `deleteAfter` is unchanged. Two limits are accepted: a password-session token that an application sends to a host can be used by that host until it expires, but not to change an unconfirmed email, whereas OAuth tokens are bound to the application's key; and a PDS can still create app passwords and deactivate the account with its service tokens. Password sessions and OAuth tokens come from Entryway, not from a PDS, and work until the departure is recorded. Incoming migrations check source tokens separately. The check relies on the DID document, so a party that holds a PLC rotation key for the DID controls what the document says.
- **Retained-source deactivation.** A migration tool deactivates the old account after the PLC move. The managed PDS forwards that `deactivateAccount` to Entryway with a service token signed by the account's former repository key, which the moved DID document no longer names. Entryway accepts that signature only for `deactivateAccount`, only while the current PLC operation names a PDS outside every managed host, never for a `departed` account, and only with the `atproto` key of the operation on the account's managed host that the move to the current destination followed (later updates on that destination are allowed; any other host in between is not). Like every service token, it cannot set `deleteAfter` (`400 InvalidRequest`), so it never schedules erasure of the retained copy. Every other method needs the key the DID document names and a document that names a managed host. Entryway checks the same key again under the account's status lock, so a request whose DID moved again, for example back to a managed host, after authentication is refused with `401 InvalidToken` before the PDS or the account changes. A directory failure during this second check is refused the same way; the tool can repeat the call with a new token. If the source host is retired, dissociated or has no PLC endpoint, the former key is not accepted and the tool gets `401 InvalidToken`; if the directory is unreachable or failing, whether for the DID document or for its audit log, the tool gets `503 UpstreamUnavailable` and can retry, and a `401` remains when the directory answers but its history is missing, invalid or does not match; the departure then needs operator reconciliation.
- **Cutoff.** Inside the settlement transaction, Entryway removes or withdraws all local credentials and active flows for the departed DID:
  - Removes the login binding (`account_bindings`), ending browser access to that DID.
  - Removes backup emails, the main legacy password, app passwords, and password-session families.
  - Removes OAuth grants, requests, tokens, approvals, and device memberships (`oauth:device-accounts`), and withdraws remembered consent.
  - Removes sign-in flows, pending email-change state, deletion authorizations, and proof challenges.

  Entryway retains primary and backup email claims (`email_claims`) and handle claims (`handle_claims`) for the departed DID. Once an account is `departed`, Entryway refuses later credential issuance, proof consumption, and service-auth JWTs.
- **Persisted departure holds.** When verification observes a departure signal that fails local qualification, Entryway records a hold in `account_departure_holds` keyed by `(did, hosting_generation)`. Entryway leaves `accounts.status` and credentials unchanged, although service tokens are refused while the DID names an outside PDS, and never holds ordinary accounts or transient PLC/PDS outages.
  - **Qualifying signals.** A signal occurs when the PLC endpoint leaves the managed host, or when an `active` account's source PDS is deactivated.
  - **Partial moves.** Verification holds accounts whose PLC moved while the source PDS stays active or absent, or whose PLC head changes during the bracket. It also holds active accounts whose source PDS deactivates while PLC still points at the managed host.
  - **Non-initial generations.** Verification holds accounts moved between managed hosts (including drained accounts), incoming arrivals, external imports, and accounts that return and depart again.
  - **Unqualified signers and retained keys.** Verification holds operator-offline-key-signed moves, moves signed by a known managed hot key without an Entryway signing record, and departures retaining any managed key or pre-move verification method key.
  - **Exclusions and lifecycle.** Entryway excludes `provisioning` accounts, accounts with active transfers or reservations, and accounts on unassociated hosts without creating a hold. Holds never auto-resolve or auto-expire; operators must reconcile them explicitly.
- **Hosts.** Departure receipts and active holds protect source hosts during drains and retirement:
  - **Drain exclusion.** Host drains never select `departed` accounts or accounts with an active hold on `(did, hosting_generation)`. Drain admission refuses held accounts and cancels pre-existing unstarted drain items without mutating the account row.
  - **Retained copies.** A `departed` account row and its receipt count together as one `retention` copy blocking host retirement until retention release:
    - Returning to the same source host reclaims the retained deactivated actor and clears `retention.retainedSources` on that host.
    - Returning to a different managed host preserves the source host's retained copy until an operator releases retention.
  - **Hold blockers.** An active `account_departure_holds` row counts as a `placement` reference on its source host. Entryway reports holds in `retirement.departureHolds` and `retirement.samples.departureHolds`, blocking retirement even after drain completion or retention release.
- **Public return.** Settled `departed` accounts can return to Entryway through the staged incoming migration path:
  - **DID-only history admission.** Incoming arrival admits an existing row only when `status` is `departed` with no login binding and no active `account_departure_holds` row. Entryway matches strictly by DID, never by email or handle, and refuses foreign claims.
  - **Owner sign-in.** Email sign-in with a departed account's primary email opens an unbound session so the owner can prepare the return. The session never binds to the departed DID.
  - **Atomic return placement.** Binding updates the existing `accounts` row from `departed` to `provisioning` and increments `hosting_generation` on both same-host and different-host returns. It atomically replaces same-DID email and handle claims and writes a fresh `account_bindings` row.
  - **Same-host actor reuse.** On a former host with a retained deactivated actor (`checkAccountStatus().activated === false`), Entryway adopts its `#atproto` and `#atproto_kem` keys. Entryway skips `createAccount` and updates the actor handle if changed.
  - **Different-host return and activation checks.** Returning to another managed host runs the standard staged `createAccount` flow and saves the repository key the new actor installed. Activation verifies the canonical DID endpoint, `#atproto` signing key, and `#atproto_kem` key before restoring `active` status.
- **Limits and policy differences.** The current implementation differs from the preceding target policy and has the following boundaries:
  - **Stateless PDS access tokens.** Settlement does not invalidate an access token verified statelessly by a stock PDS, even if first presented after settlement. Stock PDS instances accept those tokens until expiry for methods they serve themselves: after settlement a retained source still answers `uploadBlob` (a temporary, unreferenced blob) and an authenticated owner `getRepo` with HTTP 200. `createRecord` is refused because the source is deactivated, and `submitPlcOperation` because the operation no longer names the source's rotation key. After settlement, a deactivated retained source refuses Space mutations (`checkDeactivated: true`) while still answering authenticated owner Space routes until the presented stateless token expires: for ordinary access tokens, the five-minute window (`ACCESS_SECONDS = 300`) covers all listed Space read and export routes (`listSpaces`, `getSpace`, `exportSpaceMeta`, `getRepo`, `getLatestCommit`, `getRecord`, `listRecords`, `listRepoOps`, `listBlobs`, `getBlob`); for `com.atproto.takendown` tokens, the two-hour window (`TAKENDOWN_ACCESS_SECONDS = 7200`) covers the five Space export routes that accept `AuthScope.Takendown` (`listSpaces`, `exportSpaceMeta`, `getRepo`, `listBlobs`, `getBlob`). Methods the source forwards to Entryway (sessions, app passwords, account status, PLC signing, deletion) are refused at settlement.
  - **Fail-closed responses.** Unlike the target policy, revoked Entryway credentials fail closed with HTTP 400, 401, or 403 rather than returning HTTP 200 with `active: false`.
  - **Shared browser sessions.** Browser cutoff removes only the departed DID's `account_bindings` row and leaves shared Better Auth `session` rows intact for sibling DIDs.
  - **Held account credentials.** Held accounts keep their Entryway credentials usable until an operator reconciles them. Meanwhile, host drains exclude them and host retirement remains blocked.
  - **No implicit return proof.** A `departed` DID row is history, never proof of control. Returning still requires current-source service authentication, verified destination browser proof, and valid PLC cutover.

## Decisions and open requirements

The following table tracks the core migration and custody outcomes required for complete delivery.

| Item | Required outcome |
| --- | --- |
| Public migration contract | Prove public endpoint and credential compliance; record tool versions only when used |
| Custody implementation | Implement operational provisioning, rotation, and recovery for the approved key roles and ordinary departure rules |
| Cutover recovery | Reconcile partial PLC publication, target creation, and import |
| Repeated moves | Maintain repeatable per-DID move history with one active operation and safe return to an earlier host (implemented for managed moves and settled public return; multi-generation re-departure settlement remains open) |
| Empty repositories | Accept valid zero-record and zero-blob accounts |
| Active client sessions during movement | Define refresh, audience, and reauthorization behavior |
| Retention and retirement | Retain source data until agreed deletion conditions hold |

Public-protocol migration remains a release requirement regardless of tool choice. The private source fixture remains useful for deterministic failure tests, but does not substitute for public endpoint and credential coverage.

## Required recovery decisions

Any import associating an existing PDS identity with an Entryway account must establish its DID-to-email association under the account-authority contract; email verification cannot substitute for that authority or merge identities.

Operational key provisioning, backup, isolated restore, signing-key rotation, and recovery procedures are documented in [Backup, restore, signing keys, and rollback](backup-and-recovery.md). Accounts lacking independently usable rotation authority still carry explicit exit limits because an operator offline key is not a substitute for an index-0 user key, and PLC control never restores unavailable repository or blob data. Existing ePDS deployment conversion also requires its own account-authority and key-transition implementation.

# Data model, identity custody and migration

Status: current storage facts plus accepted domain contracts and implementation gaps.
Incoming migration design updated: 2026-11-11.
See [architecture](architecture.md) for domain ownership and [delivery reference](delivery-plan.md) for delivery gates.

## 1. Account identity and ownership

Use the DID as the account primary key. A separate account UUID is not required by the agreed scope.
Better Auth user IDs, browser-session IDs, devices, grants and migration-operation IDs remain separate identifiers.

Whole-PDS association import may preserve multiple accounts sharing a primary
email. Individual incoming DID migration requires a unique destination email,
which may differ from the source email. Accounts remain separate: access to one
does not grant access to the others. This accepted individual-arrival policy is
specified in [public incoming migration](incoming-migration.md); current storage
support for shared claims is not evidence that its admission checks exist.

Email changes, account recovery, and admin repairs cannot move an account to an
email already used by another account. Moving an account to an unused email leaves
the others unchanged.

An email match alone never grants account access. Linking an account to a login
still requires proof that the user controls that account.

Ordinary signup cannot create another DID for an email that already has an account.

An email is never treated as a single-account key. Flows that start from an
email list its accounts and decide explicitly, without revealing whether the
email has none, one or several (TECH-733):

- Signup and registration retry refuse an email shared by several DIDs. They
  run only after mailbox verification.
- Password login and standard-client password reset treat a shared email like an
  unknown one: login returns the ordinary invalid-credentials error, and reset
  answers without sending mail. Each DID still signs in by handle or DID. Reset
  for shared emails is tracked in TECH-783.
- Lookups that expect a DID or handle reject an email address with
  `InvalidRequest`, so the answer depends on the input format, not on whether any
  account exists.

Sign-in verifies the email before resolving its associated DIDs. One associated
DID continues directly; multiple associated DIDs require an explicit account
choice. The selected DID then continues the original authentication or
authorization flow before a session for that DID is established. Better Auth's
email-level browser session is distinct from this selected-account session.

The current implementation resolves browser access only through an established
`account_bindings` row for the persisted, verified Better Auth user. Matching an
email neither selects an account nor creates a binding. Registration records the
verified owner user ID in its existing intent and commits the binding in the same
database transaction that activates the account; retries and reconciliation use
that saved ID rather than discovering an owner by email. Startup initializes email
claims only and does not create bindings. Existing active rows without a binding
are denied browser access and cannot be acquired through signup or retry.
Restoring access requires an explicit trusted repair. No repair command is
currently available, and no automatic backfill is performed.

Account access is resolved only through explicit DID-to-user bindings. The
schemas retain support for multiple DIDs sharing a primary email claim and one
Better Auth user binding multiple DIDs; Better Auth email itself remains unique.
Ordinary account changes do not add a primary claim to an email already claimed
by another DID. Existing migration/import adapters still permit sharing; the
accepted design restricts that exception to whole-PDS association import, not
individual incoming arrivals. After OTP verification, multiple established
bindings render an explicit chooser. Its browser flow retains the verified user
identity. Resuming or submitting an account choice rechecks current bindings
before continuing with a selected DID. Switching mailboxes checks the verified
session and current flow, then starts sign-in again without carrying forward the
selected DID. The new mailbox requires fresh proof. The chooser does not create
bindings; joining-PDS association import remains unimplemented. No DID is
selected or bound from an email match alone.

The account console follows the same authority rule. A single binding keeps the
direct `/account` path; multiple bindings require an explicit choice before
settings are shown. The chosen DID travels in `/account?did=...` and each action
form. Both page reads and actions recheck the current verified user-to-DID
binding; stale, foreign or revoked selections fail rather than switching to a
remaining sibling. Each POST is checked for CSRF and carries its DID, and the
live binding is rechecked on every request. A form fails when the current
session has expired or been revoked, or when its DID's binding was revoked or
belongs to another user; it never acts on another DID. Forms carry no session
ID, so signing in again as the same user on the same device does not by itself
invalidate a form for a still-bound DID. The DID is
request-carried, not persistent selection state, and adds no storage schema.

The table below records current storage, not the full approved target. Internal
refactoring does not require upgrading existing databases; public account migration
and existing ePDS deployment conversion remain separate requirements.

| State                                  | Domain or system owner              | Current representation                                                                                                                                                                   |
| -------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account identity and status            | Accounts                            | `accounts`, keyed by DID                                                                                                                                                                 |
| Login identity binding                 | Accounts                            | `account_bindings`, unique DID and nonunique Better Auth user                                                                                                                            |
| Email and handle claims                | Accounts                            | Primary claims may repeat across DIDs and coexist with a pending primary-email change; backup claims cannot overlap primary claims, and backup and pending claims are mutually exclusive |
| Verified browser identity and sessions | Access / Better Auth adapter        | Better Auth-owned tables                                                                                                                                                                 |
| Device-to-account membership           | Access                              | Indexed provider membership by DID and device ID                                                                                                                                         |
| Clients, grants and protocol state     | Access / OAuth provider adapter     | Provider stores, partly using namespaced JSON storage                                                                                                                                    |
| Current placement                      | PDS fleet, exposed through Accounts | `pds_id` in the account row; the PDS registry supplies hosts                                                                                                                             |
| Transfer progress                      | PDS fleet workflow                  | Legacy operation store and newer versioned workflow/checkpoint tables                                                                                                                    |
| Public custody evidence                | Identity                            | Import-time custody inventory; not a complete key lifecycle registry                                                                                                                     |
| Repository, blobs and repository key   | Hosting PDS                         | Reference PDS-managed storage                                                                                                                                                            |

The database boundary stores account authority, browser authentication, OAuth
state, mail and workflow journals in one selected database: `account-authority.sqlite`
under `STATE_DIRECTORY` (default `/data`) for SQLite, or the configured PostgreSQL
database. Table and variable names describe their purpose, without
project prefixes. `accounts` stores DID authority; `account_bindings` links a DID
to a verified Better Auth user, while Better Auth owns the distinct `account`
table. `email_claims`, `handle_claims` and `backup_emails` hold account claims;
`migration_reservations` holds destination reservations; `key_value_state` holds
namespaced JSON state; `schema_identity` records the exact fresh schema asset hash.

This naming change starts from a fresh database. There is no data conversion,
old-name alias or automatic upgrade from the earlier schema. New installs and
sandbox runs initialize the renamed schema directly. Backups must come from the
same schema generation. Upstream PDS configuration keys retain their mandated
names.

The implemented database boundary uses Drizzle ORM `1.0.0-rc.4` for SQLite and
PostgreSQL. Single-node operation supports either database; multi-node operation
requires PostgreSQL. Both must preserve the same identity, uniqueness and atomicity rules;
dialect-specific indexes, JSON queries, timestamps and error translation stay
inside the database adapter. Fresh schemas replace old layouts without a data
conversion path. [Shared ownership and recovery](shared-operations.md) defines
account/mail coordination and operator-verified recovery. Mail payloads are retained only while queued or claimed; terminal outcomes clear proof tokens and administrative content. [Deployment profiles](deployment-profiles.md)
cover bounded node loss and shared-database refusal/recovery; they do not qualify
general disaster recovery or change custody. See [database configuration](database.md).
The existing ePDS deployment-conversion requirement is separate.

## 2. Logical model

This diagram describes the target relationships, including the approved multiple-DID email association.
It does not prescribe new physical tables for provider-owned data.
Repeatable transfer history is a target addition; the PDS registry is implemented ([database](database.md#staging-a-pds-configuration)). The current journal limits a DID to one workflow.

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

The current schema permits repeated account email claims and repeated
`account_bindings.user_id` values; the DID remains the account primary key and
permits only one binding per DID. Better Auth email remains unique.
`BROWSER_SESSION` represents the email-level Better Auth session, not selected-DID
authentication. Security-revocation flows invalidate every Better Auth session
for the shared user. Ordinary verified email changes instead retain sessions on
the previous user while atomically rebinding the selected DID to its verified
destination user; those sessions are not migrated. OAuth and account data remain
DID-scoped. The [login sequence](architecture.md#5-login-and-application-authorization)
keeps those steps separate.

Device membership requires uniqueness for its device/DID pair.
Grant/session implementation must retain the provider's real cardinalities and token-family semantics.
The logical `GRANT` box is not permission to replace the provider's schema.
The target allows many historical transfers per DID, with at most one active transfer.

## 3. Transaction and storage rules

- Keep identity binding, email authority and claim changes atomic on both databases.
- Await database operations and carry one transaction context through all authority changes.
- Use database-backed ownership and conditional updates across application instances.
- Claim mail attempts and workflow execution atomically; reject stale completion.
- Increment rate counters and supersede challenges atomically across instances.
- Isolate pinned Better Auth table knowledge in an adapter with upgrade contract coverage.
- Do not distribute the existing transaction across unrelated API calls without equivalent consistency guarantees.
- Journal an operation before issuing its external side effect.
- Use stable operation IDs, version checks and idempotent checkpoints.
- Treat a timeout as an unknown outcome. Observe remote state before retrying a mutation.
- Reconcile local placement, DID document and PDS state after interruption.
- Keep snapshot payloads outside account rows; verify their manifest and digests before reuse.
- Retain history when completing a transfer. Release only its active-operation reservation.

The database foundation retains the imported account constraints and journal
invariants in fresh Drizzle schemas and transactional operations. Namespaced JSON
state and pinned provider-table integration stay inside the database boundary.
Repeatable transfer history remains separate work. [Durable operation ownership and
verified recovery](shared-operations.md) do not establish a complete custody or
repeated-transfer product.

## 4. Custody boundaries

Hosting location and identity authority are separate concerns. A move between
managed PDS instances preserves the DID and Entryway relationship. The PDS retains
its private repository signing key; Entryway uses only the public reference in
identity operations. Repository signing and PLC rotation are distinct authorities.

The approved approach follows the [Rust Entryway design reference](reuse-assessment.md#custody-design-reference):
Entryway holds a hot PLC rotation key and the operator keeps an offline recovery
key. A user recovery key is optional and may be added during migration or any
other authorized PLC operation. For new genesis, the priority is the user key if
supplied, then the operator offline key, then the hot Entryway key. This is not a
requirement for exactly three rotation keys. When an existing PDS joins, preserve
its existing PLC rotation authority subject to valid PLC rules and limits; do not
replace it mechanically with the genesis arrangement or assume that its repository
signing key is a recovery key.

New registration now requires the public-only `plcRecoveryKeyDid` operator recovery
reference. Its ordered genesis list is selected before PDS key allocation and
retained in the pending intent; changing deployment defaults does not rewrite that
selection. A saved signed genesis is reused unchanged. If unsigned pending work
requires a hot signer no longer available, it remains pending with
`RequiredSignerUnavailable`. Public references do not prove private-key backup,
independent custody or operational recovery readiness.

The concrete PLC signer keeps private material in an ECMAScript private field.
Public-update authorization receives only unsigned facts and the candidate CID.
`custody_operations` retains immutable unsigned public facts and `custody_history`
retains signature-release authorization events. Identical event retries are no-ops;
changed event identity or operation facts conflict. These fresh-schema tables do
not implement a historical database upgrade.

Directory audit observations retain immutable public operations and append-only
publication/nullification events with explicit supporting observation IDs. Immutable
`custody_observations` retain the public evidence and configured directory URL,
even after a newer snapshot supersedes them. Observation retries with changed
directory, owner or evidence conflict. These records commit with history and the
atomically fenced last-observed
snapshot. Signing events never promote authority. The configured PLC directory is
trusted for canonical branch selection, historic timestamps and nullification;
publication provenance is `directory-observed-publication`; nullification provenance
is `directory-asserted-nullification`, not independently verified historic recovery
timing. Both require matching immutable supporting observations. Synthetic fixtures
may record fixture-confirmed publication but cannot assert directory nullification.
Signed events cannot carry directory evidence. Signed operation CIDs include the
signature: unsigned history cannot recompute that CID. The concrete signer or
validated directory observation supplies the binding; storage validates its
canonical DAG-CBOR SHA-256 CID shape. Envelopes, DIDs, recomputed CIDs, supported keys
and predecessor-linked surviving signatures are validated with the pinned library.
An unexplained regression or branch change without explicit nullification of the
previous head preserves the old snapshot and fails. Tombstone is observed state,
not an assertion of irreversible finality. No clock patch or custom recovery
validator is used.

The internal `refreshCustodyObservation(did)` operation admits `custody-observe`
through existing ownership. It never grants account access, mutates account
binding or clears uncertain writes. Conflicting pending admission blocks refresh;
it is available only to internal operator tooling, not a new public route.
PLC confirmation alone now reuses durable mail delivery: its challenge and mail
queue commit together and SMTP runs afterward. Other legacy XRPC mail flows are
unchanged. Public identity qualification covers optional-key addition and bounded
departure using destination service authorization and the unchanged stock PDS;
full repository/blob migration and recovery qualification remain separate requirements.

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

| Material                            | Custody direction                 | Rule and remaining operational work                                                                      |
| ----------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Email proof and browser credentials | Access / Better Auth              | Destination login binding; expiry, revocation, freshness and retention remain separate                   |
| Hot PLC rotation signing key        | Entryway signing module           | Routine authorized operations; provisioning, backup and rotation need implementation                     |
| Offline PLC recovery key            | Operator, offline                 | Recovery authority; protection and recovery procedures need qualification                                |
| User recovery key, when supplied    | User or user-authorized custodian | Optional PLC rotation authority; may be added through an authorized PLC operation                        |
| Repository signing private key      | Hosting PDS                       | Distinct from PLC rotation; never copy into Entryway account or workflow state                           |
| Registry keyring                    | Operator, on every node           | Encrypts stored host credentials; distinct from repository signing and PLC rotation keys                 |
| Outbound PDS admin password         | Operator, per host revision       | Stored encrypted under the registry keyring; distinct from repository signing and PLC rotation authority |
| Inbound callback verifier           | Operator, per host revision       | Stored as a digest only; distinct from repository signing and PLC rotation authority                     |
| OAuth issuer key                    | Access / provider adapter         | Lifecycle distinct from PLC and repository keys                                                          |
| Public custody records              | Identity                          | Public purpose, fingerprint, custodian, lifecycle and change history                                     |

Normal departure uses standard PLC confirmation, signing and publication. A valid
destination key set may replace former host authority; no separate operator
approval or equality between source and destination emails is required. A user
can leave without a refusing operator only when they control or can authorize a
valid PLC rotation key independently. The operator's offline key alone does not
provide that independence. Identity control also cannot recover repository or
blob data that is unavailable; source availability or a usable backup remains a
separate requirement.

Legacy fixture inventory retains its four-purpose validation and explicitly
fixture-derived provenance. Directory observations accept account-mode inventories
with any protocol-valid ordered rotation list and unknown custodians; public keys
alone never establish who possesses their private counterparts. Configured public
references and unknown directory-observed custody remain distinct assertions.
A production key-management product, retention periods and detailed provisioning
procedures are not selected by this policy.

<a id="5-three-migration-cases"></a>

## 5. Migration and whole-PDS joining

| Case                                      | Stable state                                                | Changing state                                           | Required behavior                                                                                       |
| ----------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Individual external account into Entryway | DID and user data                                           | Login binding, host and permitted PLC authority          | Public protocol operations and normal credentials; no operator database edits or private fixture APIs   |
| PDS A to PDS B within Entryway            | DID, account binding and Entryway relationship              | Placement, repository key reference and hosting endpoint | Resumable move with record/blob integrity and working client access                                     |
| Individual account leaving Entryway       | DID and user data                                           | Host and permitted PLC authority                         | Valid destination keys may replace former host authority through standard PLC operations                |
| Whole existing PDS joining Entryway       | DIDs, hosted data and valid existing PLC rotation authority | Entryway integration and login associations              | Import established DID/email associations, including multiple DIDs for one email; do not merge accounts |

For an individual migration, the standard PLC confirmation, signature and
publication flow authorizes the DID transition. Source and destination email
addresses may differ. Destination email verification establishes the new login
binding; it is separate from PLC authority and introduces no bespoke DID-ownership
proof. Neither email equality nor an email match substitutes for the standard
PLC flow. Standard endpoint authentication, service-auth credentials, scopes and
audiences still apply; PLC authorization does not by itself authorize every
endpoint call.

Whole-PDS joining instead imports the established DID/email associations of that
PDS, as described in the [account model](#1-account-identity-and-ownership). It is
not an individual email-matching migration and does not require moving each
repository to a new host.

Migration acceptance is compliance with public protocol endpoints and normal
credentials. No particular migration tool or version must be selected. If a tool
is used, record its version for reproducibility; the client choice does not define
the acceptance contract.

### Accepted public incoming pathway

[Public incoming migration](incoming-migration.md) defines the accepted
client-driven process for an unchanged PDS already behind Entryway. Browser OTP
produces destination arrival authorization, separate from configurable operator
invite codes and standard source DID proof. On a staged destination, the source remains canonical during import. One source signature authorizes the final endpoint, installed repository key and approved rotation list. See [staged migration](incoming-migration.md#stage-the-transfer-before-moving-the-did). On the default path, Entryway publishes a source-signed
authority handoff, then signs the destination operation supplied to stock creation.
Creation publishes early cutover and creates active; a separate deactivation
precedes client imports. This exposure is explicit, not atomic inactive creation.

The accepted design binds the saved verified user atomically after confirmed
backend provisioning and deactivation, before transfer, so the tool can receive
destination credentials. A bound migration-pending account is not active and
cannot bypass guarded activation or ordinary-access restrictions. This differs
from the current fixture's post-transfer binding and does not change existing
signup activation semantics. The routes are mounted (see
[mounted surfaces](incoming-migration.md#development-mounted-surfaces-and-pending-guard));
public qualification remains open. Custody facts that hold in the mounted code: a
source service JWT proves control of the source key for one method and is never
hosted authority, a pending DID has no hosted account for it to act on, the saved
user comes from the arrival and its browser proof and never from email alone, and
the arrival code is shown once and stored only as a hash.

The user accepted the [C4 client-managed contract](incoming-migration.md#c4-client-managed-migration-contract-accepted)
on 2026-11-11, replacing the former Entryway final-source/inventory certification
and global verification-to-activation write-barrier requirement. The client owns
record/blob transfer, checks its chosen transferred state and requests activation
when it chooses; concurrent/later source writes and unavailable blobs may be absent.
Counts, zero missing blobs and completion flags are diagnostics/intent, never
source ownership or independent completeness proof. Entryway still checks authorized
intent, canonical PLC endpoint/key/rotation custody/handle, expected placement,
saved-user binding, backend state and durable ownership on every pending activation
path. Uncertain writes retain isolation/drain recovery and idempotent journals.
Source deactivation follows confirmed destination activation as a client action.
This decision changes neither early cutover nor the access-JWT revocation gap;
credential lifecycle, public integration and runtime qualification remain pending.

Tools may implement an Entryway-specific public journey; no particular tool is
mandatory or assumed compatible. Arrival-code expiry does not release uncertain
operations or reverse published custody. No automatic destructive cleanup or
source deletion is introduced by this design.

### What the imported external fixture actually does

This diagram records existing synthetic choreography. It does not establish public-protocol migration compliance.
Each checkpoint must describe observed state, not merely that an HTTP request was sent.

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

Operators recovering a synthetic external import must account for the first-target-dispatch
eligibility check occurring **after** the source authority handoff. If the reserved
host becomes ineligible before that dispatch, placement is refused and the workflow
remains at `authority-handed-off`. Re-enabling the host does not resume a refused
reservation, and starting another workflow for that DID is refused too. There is
no supported automatic replacement destination or recovery for this state; this
limit does not introduce a drain restriction or a cleanup policy.

Target creation is not atomically inactive. Public identity can change before repository import.
Investigate client and relay observations, interruption recovery and public-protocol compatibility around the known PDS contract.
No PDS modification is proposed.

### Retained source after public departure

The owner disposition recorded 2026-12-03 in the TECH-690 Linear thread (comment
`8c21fb02-549d-470b-aed7-1fa0c00ae0c2`) accepts the following retained-source
contract for a DID that has publicly departed the managed host. It records decided
policy, not verified stock behavior: it alone authorizes no code, schema, evidence
or admission-logic change, and runtime qualification remains separate work.

Two facts establish verified departure: a validated canonical PLC update points
away from the managed host with approved replacement custody, and the old PDS is
independently observed as deactivated. Revocation of departed-DID authority is
immediate once both facts are present, with no grace window. An unconfirmed
request, a transient missing response or ordinary user deactivation without
external cutover does not establish departure.

Old source password login, refresh and session metadata for a departed DID answer
as an inactive informational session: HTTP 200, `active: false`, status
`deactivated`. This informational rule applies to applicable metadata and session
reads involving old browser sessions, OTPs, app passwords, legacy access and
refresh credentials, and OAuth DPoP access and refresh credentials. It does not
assert that every endpoint accepts every credential type. Neither OTP nor a
credential exchange grants authority, and a session receipt is not a write
credential. Every
authority-bearing operation refuses, including writes, activation, signing,
app-password issuance and OTP reclaim; a former signer must not authorize PLC
updates with removed keys, and a recorded mismatch is a gap, not an accepted
alternate outcome. DID-scoped app passwords, refresh authority and grants retire,
selected sessions and devices disconnect from this DID without blanket revocation
of sibling browser sessions, and no credential is copied to the destination.
Refusal is verified by observation even during a token's remaining lifetime, which
does not claim cryptographic invalidation; the access-JWT revocation gap recorded
in the [client-managed migration design
reference](reuse-assessment.md#client-managed-migration-design-reference) remains
open.

Handle and email claims of a departed DID stay retained as same-DID reservations
and preserve their history; they are not released to other accounts while
retained. Neither a reservation, an old email OTP nor backup-email recovery
confers ownership. The departed DID is excluded from active sign-in and chooser
selection, and a link kept for audit is non-authorizing. Other DIDs of the same
user, their verified emails and their sessions are untouched.

Retain a DID-keyed, inactive historical placement, never advertised as an active
host. Preserve signed history: releasing a signature is not observation of
canonical publication. Old credentials can never reactivate a retained source:
retained repositories and blobs stay inactive with no source writes, and matching
DID is a lookup only. Active, provisioning or uncertain states remain blocking.
A return runs through the supported return operations with fresh verified owner,
source and PLC authority, never through legacy reactivation; reuse a qualifying
inactive retained actor rather than clone it.

Retained source account, repository, blobs and backups are kept by default. Only
an operator-authorized procedure erases retained data, with explicit authority for
this DID, no unresolved move, retry or return, no conflicting hold, and explicit
acknowledgement of which copies would be lost and what independently verified
backups exist, possibly none. Erasure is refused when identity, target,
authorization or holds are uncertain. No automatic deletion, timer or auto-purge
runs, and unrelated or shared bytes are never deleted because a single DID left.
Retained, inaccessible, verified-deleted and unknown stay distinct: not publicly
served is not erased, and a recovered PLC key restores control, not an unavailable
CAR or missing blob bytes. No retention period, backup guarantee or recovery of
private AppView preferences is implied.

A partial or uncertain move is held indefinitely for operator reconciliation: it
is never automatically retried, completed or reverted, and neither erased nor
restored on partial evidence; logs retain only stable state and operation
identifiers. The adopted incoming and return path stages the transfer before
switching the DID (merged as PR #44, `d26d65b`, with the staged profile built from
[upstream PDS PR #5831](https://github.com/bluesky-social/atproto/pull/5831); see
[staged migration](incoming-migration.md#stage-the-transfer-before-moving-the-did)).
The DID keeps its original rotation keys at the source while the client transfers and
verifies the repository and blobs, one source-signed operation then moves the DID
and retires only the explicitly selected keys, and the source deactivates after
destination activation. The hold is not a workaround for the legacy default path,
whose early cutover followed by active creation and a pause remains as described
in the [accepted public incoming pathway](#accepted-public-incoming-pathway) until
a later documentation pass reconciles it: even with the staged ordering, an
interrupted arrival can leave a published handoff with an incomplete transfer, a
lost response or a retry whose effect is unclear. Neither publication nor
destination account state alone authorizes the next action.

## 6. Decisions and corrections required

| Item                                   | Required outcome                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------ |
| Public migration contract              | Prove public endpoint/credential compliance; record tool versions only if used |
| Custody implementation                 | Implement the approved key roles, valid priority and ordinary departure rules  |
| Cutover recovery                       | Reconcile partial PLC publication, target creation and import                  |
| Repeated moves                         | Many operations per DID; one active operation; safe return to an earlier host  |
| Empty repositories                     | Accept valid zero-record and zero-blob accounts                                |
| Active client sessions during movement | Define refresh, audience and reauthorization behaviour                         |
| Retention and retirement               | Keep source data until the agreed deletion conditions hold                     |

Public-protocol migration remains a release acceptance requirement. Tool selection
is not a prerequisite. The private source fixture remains valuable for deterministic
failures, but cannot substitute for public endpoint and credential coverage.

## Required recovery decisions

Any import that associates an existing PDS identity with an Entryway account
must establish the DID/email association under the account-authority contract.
Email verification cannot substitute for that authority or merge identities.

The key roles and normal departure rules are settled above. Remaining work covers
provisioning, protection, backup/rotation procedures, recovery execution and data
availability when the old Entryway is offline or refuses assistance. Accounts
without independently usable rotation authority need explicit exit limitations;
an operator offline key is not a substitute. Existing ePDS deployment conversion
also needs its account-authority and key-transition implementation. These are
later authentication, migration/fleet and operational delivery requirements, not
new database or deployment foundation work. Decisions and acceptance criteria live in the [Linear project](https://linear.app/hypercerts/project/epds-entryway-888a35a63fe4) and [project document](https://linear.app/hypercerts/document/m1-acceptance-matrices-epds-parity-protocol-and-migration-196f21e01e71).

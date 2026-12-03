# Entryway architecture

Status: vertical feature structure; product requirements and gaps below remain explicit.
Updated: 2026-10-07. This document distinguishes target behaviour from implemented behaviour.

Read alongside the [delivery reference](delivery-plan.md), [data and custody design](data-custody.md),
[reuse assessment](reuse-assessment.md), and [local test guide](testing.md).

## 1. Purpose and fixed boundaries

Build an Entryway for several unchanged Bluesky reference PDS instances.
Move ePDS email OTP authentication into the supported Entryway integration boundary.
Preserve ePDS login behaviour and provide a styled account page.

The complete service must meet applicable ATProto, OAuth and XRPC contracts.
Migration acceptance is compliance with public endpoints and normal account
credentials, without operator database edits or private fixture APIs. Existing
unmodified tools may exercise those contracts; no specific tool or version is a
prerequisite. Record versions only for reproducibility when a tool is used.

Use the reference PDS hooks, lexicons and tests as the integration contract.
Do not fork or patch the PDS. Keep the upstream ATProto OAuth provider.
Better Auth supplies browser authentication and email proof; it does not replace that provider.

Google/GitHub OIDC is on the roadmap and excluded from initial delivery.
Scaling, request balancing and failover are in scope for resilience. Recovery,
backups and explicit transaction boundaries remain required.

The database boundary implements SQLite and PostgreSQL through Drizzle ORM,
pinned to `1.0.0-rc.4`, with asynchronous operations and shared authority transactions.
[Shared operation ownership](shared-operations.md) coordinates account work, mail
and authentication; [deployment lifecycle](deployment-profiles.md) defines bounded
readiness, draining and replica checks. Single-node operation accepts SQLite or
PostgreSQL; multi-node configuration requires PostgreSQL.
See [database configuration and contracts](database.md). These code changes start
from fresh state: no backward-compatibility layer or existing-data conversion is
required. This does not remove public account migration or conversion of an
existing ePDS deployment from product scope.

## 2. System overview

One deployment is one Entryway authority: replicas share its issuer, signing
configuration and account/authentication state. Another organization may run its
own fully isolated Entryway, with separate authority, custody and state. No
inter-Entryway federation, shared login or email-discovery router is expected;
coordinating those authorities would add custody complexity. This does not remove
public ATProto/OAuth discovery, endpoint compliance or account migration between
hosts through the standard protocol. Earlier shared-discovery/router proposals
are superseded historical context, not deferred implementation requirements.

This is the target responsibility map. Fleet registration, placement, drain, retirement guards, successor revisions and credential rotation are implemented; reference reconciliation (TECH-689), whole-PDS conversion and public-protocol migration acceptance remain incomplete.
The account page is part of Entryway. Better Auth and the provider run inside each
application instance; feature boundaries do not prescribe separately deployed services.
PDS instances own repository data and private repository signing keys, distinct
from PLC rotation authority. The approved custody model uses an Entryway hot PLC
key, operator offline recovery and an optional user recovery key. Existing PDS
rotation authority is preserved on adoption within PLC rules; normal departure
may replace former host authority with valid destination keys. See
[custody boundaries](data-custody.md#4-custody-boundaries) for priority and exit limits.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#FFFFFF","primaryTextColor":"#172B4D","lineColor":"#45556C","edgeLabelBackground":"#FFFFFF","fontFamily":"Arial"},"flowchart":{"nodeSpacing":40,"rankSpacing":55,"curve":"linear"}}}%%
flowchart LR
  browser["Browser<br/>Login and account pages"]
  client["ATProto application<br/>OAuth client"]
  ingress["One canonical issuer<br/>Request balancing and readiness"]
  subgraph entryway["One Entryway authority: application replicas"]
    api["Web and XRPC adapters"]
    domains["Vertical features<br/>Accounts · Login · Authorization · Migration"]
    ba["Better Auth<br/>Email proof and browser sessions"]
    oauth["ATProto OAuth provider<br/>Authorization and tokens"]
    storage["Database boundary<br/>Drizzle ORM 1.0.0-rc.4"]
  end
  store[("Single node: SQLite or PostgreSQL<br/>Multiple nodes: PostgreSQL")]
  pds["Unchanged reference PDS instances<br/>Repositories, blobs and repository keys"]
  plc["PLC directory<br/>Public identity operations"]
  mail["Email transport<br/>Mailpit in local tests"]
  browser -->|"OTP, account actions and consent"| ingress
  client -->|"Discovery, PAR and token requests"| ingress
  ingress -->|"Ready application instance"| api
  api -->|"Invoke owned policy"| domains
  domains -->|"Verify browser identity"| ba
  domains -->|"Apply authorization decisions"| oauth
  domains -->|"Atomic state operations"| storage
  ba -->|"Authentication persistence"| storage
  oauth -->|"Protocol persistence"| storage
  storage -->|"Read and commit"| store
  domains -->|"Deliver email"| mail
  domains -->|"Provision and administer hosts"| pds
  pds -->|"Delegate account and identity requests"| api
  domains -->|"Sign and submit identity changes"| plc
  client -->|"DPoP-protected repository requests"| pds
  classDef blue fill:#DBEAFE,stroke:#315582,color:#172B4D,stroke-width:2px;
  classDef violet fill:#EDE9FE,stroke:#65538A,color:#172B4D,stroke-width:2px;
  classDef mint fill:#DCFCE7,stroke:#32694D,color:#172B4D,stroke-width:2px;
  classDef peach fill:#FFEDD5,stroke:#8A5A2B,color:#172B4D,stroke-width:2px;
  class browser,client blue;
  class ingress,api,domains,ba,oauth,storage violet;
  class pds,store mint;
  class plc,mail peach;
  style entryway fill:#F8FAFC,stroke:#64748B,color:#172B4D
```

The provider and Better Auth also persist their own state through their adapters.
The overview groups persistence for readability; domain ownership is defined below.
Arrows describe interactions, not direct permission to read another component's tables.

## 3. Feature ownership

Each application instance contains the same vertical features. Each feature owns the operation that a
user performs, its HTTP/XRPC handlers, feature-specific page and tests.

| Feature              | Owns                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| email-login          | Email proof, login flow and browser-session ending                                               |
| account-registration | Reservation/provisioning, signup proof, invitations and signup page                              |
| account-settings     | Email/backup/password changes, status and account summary                                        |
| account-deletion     | Deletion proof and durable PDS deletion completion                                               |
| handle-change        | Hosted-handle validation, PLC publication and PDS callback                                       |
| account-recovery     | Backup proof and replacement email recovery                                                      |
| oauth-authorization  | Provider configuration, authorization/consent and scope references                               |
| connected-apps       | Grants, device memberships, browser sessions and app passwords                                   |
| pds-migration        | Existing-account movement and its proof/progress                                                 |
| pds-registry         | Operator registry routes: staging, checks, association, lifecycle, successor revisions, rotation |
| external-migration   | Typed import journal/state machine and synthetic import orchestration                            |

A feature does not import another feature. Short root compose modules wire explicit
operations together. Shared accounts code owns common facts, validation and proof
primitives. A shared account summary can display feature-owned panels supplied by
composition without importing those features.

Browser pages are Svelte 5 components rendered on the server inside Express.
Each feature exposes its components through one `ssr.ts` module, imported as
`#entryway-ssr/<feature>`; shared components live in `src/ui`. Express keeps
routing, cookies, status codes, headers and redirects. A component receives
typed display data, the CSRF token and the selected DID, and renders native
forms that work without JavaScript. Binding checks, fresh proof and credential
writes stay in the feature's handlers. The architecture check rejects a
component importing database, HTTP, protocol or account modules, or server
packages. Components escape their output; `createRawSnippet` only combines
markup that Svelte has already rendered. `src/ui/page.ts` wraps the body in a
shell chosen by the handler: `oauth` (497px), `standalone` (420px), `settings`
(640px) or the full `account` console. The server selects the brand from the
validated client ID; client metadata never changes the palette.

Browser forms for emailed account proofs retain the opaque challenge ID separately
from the visible code, then combine them server-side. Render selectors as hidden
fields; never infer a selector by searching for a code.
The primary-email change flow is the reference for browser-only proof issuance.
Keep default protocol/XRPC proof-token behavior unchanged.
Changes to shared transaction contracts, browser identity, signing custody and
schema initialization require coordinated review. See AGENTS.md for enforceable source rules.

## 4. Three boundaries

| Boundary               | Port                                                     | Implementation                                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser authentication | Normalized verified identity/session operations          | Better Auth                                                                                                                                                                                                          |
| Mail sending           | Deliver a fully formed message                           | SMTP                                                                                                                                                                                                                 |
| Database               | Focused asynchronous readers and atomic state operations | Drizzle ORM `1.0.0-rc.4`; fresh SQLite/PostgreSQL schemas and async operations. Single node accepts either backend; multi-node configuration requires PostgreSQL; complete production qualification remains separate |

PDS, PLC, OAuth provider and signing operations are concrete modules. They do not
have parallel interchangeable port hierarchies. Provider state storage belongs to
the database boundary. Mail templates/retry/expiry remain concrete delivery logic;
its persistent outbox contracts live under database.

`src/features/<feature>/` is the starting point for a feature change.
`src/main.mjs` owns startup/shutdown and workers; `src/app.mjs` owns middleware and
route ordering; `src/compose-*.mjs` assembles features. Shared HTTP/UI helpers are
under `src/http` and `src/ui`. The database boundary serializes fresh schema
initialization and checks the dialect asset hash stored in `schema_identity`;
Better Auth does not run separate schema mutations.
The build emits `dist/src`; preserved MJS ownership is inventoried in
[source ownership](source-ownership.json). TS remains strict; MJS extraction is
not a claim of full typed conversion.

The database account-authority helper retains pinned Better Auth schema knowledge.
Email authority, claims, identity mappings and invalidation remain one atomic
transaction, with rollback contracts. PostgreSQL requires asynchronous operations;
callers must await completion without splitting the authority transaction into
unrelated provider calls. Browser authentication proves a browser
identity; PLC custody and DID authority remain separate.

Synthetic source migration clients/signers live in tests/fixtures. The current
external-import service has two explicit type-only references to these concrete
classes because its only current invocation is the managed synthetic harness;
those imports are erased from runtime output. They are not a public source
implementation. Public-protocol migration and implementation of the approved
custody model remain release gates. Standard PLC confirmation, signature and
publication authorize individual migration; destination email proof separately
binds login and may use a different address from the source. Whole-PDS joining
imports established DID/email associations. Neither route adds a bespoke ownership
proof or permits email matching alone to establish DID authority.

The [incoming migration contract](incoming-migration.md#c4-client-managed-migration-contract-accepted)
was updated by user decision on 2026-11-11: the client owns record/blob transfer,
checking its chosen state and choosing when to request activation. Entryway guards
authorized activation using canonical identity/custody, placement, saved-user binding,
backend state and durable operation ownership. It does not certify a final source
head or full inventory, or provide a global verification-to-activation write barrier.
Concurrent or later source writes may miss the transfer. Staged-capable backends create a deactivated repository under the existing DID. The source signs the final PLC move after the client has verified the transfer. Existing backends use the earlier cutover and pause sequence. Both paths use the same pending-account and operation-recovery guards. See [staged migration](incoming-migration.md#stage-the-transfer-before-moving-the-did). The external-migration feature now owns the mounted incoming routes
(browser pages and strict JSON, and the tool-facing XRPC surfaces selected by the
`Entryway-Arrival-Code` header), registered explicitly through
`compose-incoming-arrival.mjs` and `app.mjs`. A pending arrival is refused by a mix of
existing checks (`assertNoMigration`, the `provisioning` status) and the explicit
predicate and action names in `accounts/pending-arrival.ts` (one enforcing caller;
a single enforced guard is follow-up work); one activation operation
serves the saved user, an authorized client and the stock PDS's forwarded
`activateAccount`. Tracked credentials are the existing legacy families, so a stock
PDS keeps accepting an already-issued access token until it expires (five minutes)
after recovery. Ordinary refresh and activate now do one family lookup first. The cookie-less tool resolution (arrival code selects the arrival
and its saved user) is accepted by both developers. Operator recovery over HTTP reaches an arrival's acknowledged activation receipt
through the `arrival:<did>` resource. This is not stock-PDS
public journey or recovery qualification, which remains open; see
[incoming migration](incoming-migration.md#development-mounted-surfaces-and-pending-guard).

The architecture checker resolves real imports, including TS/MJS aliases, dynamic
imports and require. It rejects extra ports, raw SQL/SMTP/Better Auth access outside
owned boundaries, feature-internal imports, runtime cycles and impure rule modules.

## 5. Login and application authorization

The sequence shows the implemented phase-one sign-in path for established
bindings, not complete ePDS parity. Email OTP is verified before bindings are
resolved; zero or one associated DID retains the existing path, while multiple
bindings render an explicit chooser. The joining-PDS association import remains
unimplemented, so an association not present as an Entryway binding is not
eligible for sign-in. The resolver returns `selection-required` and never chooses
from an email match alone; see [account identity](data-custody.md#1-account-identity-and-ownership).
A remembered device is fresh for seven days; stale device authentication returns
to email OTP for the selected DID. The authentication check revalidates the live
DID binding before refreshing that DID's device membership. Account-console
sensitive actions keep their separate ten-minute rule on the Better Auth session,
which a confirmation by email code can renew ([Confirm it's you](#confirm-its-you)).
Client trust is one Entryway-wide list. Consent is skipped only by the opt-in
[signup consent skip](#client-trust-and-signup-consent-skip), by provider silent
sign-on, or by the [email-hint sign-on](#client-trust-and-signup-consent-skip). Configured local public
and confidential client flows have verified hint acceptance, seven-day
freshness and consent behavior. Full ePDS production consent/freshness parity
remains outstanding.

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryTextColor":"#172B4D","lineColor":"#45556C","actorBkg":"#DBEAFE","actorBorder":"#315582","actorTextColor":"#172B4D","signalColor":"#45556C","signalTextColor":"#172B4D","noteBkgColor":"#FFF1D6","noteTextColor":"#172B4D","noteBorderColor":"#8A5A2B","activationBkgColor":"#EDE9FE","activationBorderColor":"#65538A","fontFamily":"Arial"}}}%%
sequenceDiagram
  autonumber
  participant C as OAuth client
  participant B as Browser
  participant E as Entryway / provider
  participant A as Better Auth
  participant P as Selected PDS
  C->>E: PAR with scope and PKCE challenge
  E-->>C: Request URI
  C->>B: Navigate to authorization endpoint
  B->>E: Enter email in the original authorization flow
  E->>A: Request and verify email OTP
  A-->>E: Verified email and email-level browser session
  E->>E: Resolve DIDs from established email associations
  alt One associated DID
    E->>E: Select the associated DID directly
  else Multiple associated DIDs
    E-->>B: Show associated accounts
    B->>E: Explicitly choose a DID
  end
  E->>E: Resume original flow with selected DID and PDS placement
  Note over B,E: Complete account authentication and apply freshness policy
  B->>E: Approve or deny when consent is required
  E->>E: On success, establish selected-DID session
  E-->>C: Authorization callback with code, state and issuer
  C->>E: Exchange code with PKCE and DPoP
  E-->>C: DPoP-bound tokens and subject DID
  C->>C: Verify returned identity and discovery chain
  C->>P: Scoped XRPC request with DPoP proof
  P-->>C: Account or repository result
```

The Better Auth session proves the email identity; it does not itself select or
authenticate a DID. Only established bindings are eligible for account choice;
matching an email cannot add authority over an unbound DID. The email chooser is
distinct from the existing OAuth device-account picker: it appears only after OTP
verification and binds the pending flow to that verified browser identity.
Submission re-reads current bindings, requires a bound DID, and limits consent to
the chosen DID while preserving the original PAR, client and requested scope.
Until consent is approved or denied, the same verified session may choose a
different bound DID from the consent page; consent then applies only to the
latest choice. Stale selected accounts re-enter the existing visible email-OTP
flow.

A handle or DID `login_hint` for an active account with an email that this
browser does not remember goes straight to the code step, with the email masked. A hint matching
one fresh remembered session is provider silent sign-on (see below). Anything
else (unknown hint, stale session, `prompt=create` or `prompt=select_account`)
shows the sign-in page. Untrusted public clients have every prompt except
`create` stored as `consent`, so `select_account` is undetectable there.

Automatic codes and their re-sends have their own budget: two per account per
ten minutes, separate from the email form's five per email. Only a send that
names the email, typed or as an email `login_hint`, spends the email budget, so
knowing a handle is not enough to use it up. Once the account budget
is spent, the page shows the email form, still bound to the account, with a
note naming the masked address; typing the email sends under the email budget.
A remembered account's "Sign in with an email code" button uses the email budget
because it requires a device session for that DID.

Yellow steps count against the account's two automatic codes; blue steps
count against the email's five. Counters reset at fixed ten-minute marks.

```mermaid
flowchart TD
    A["Hinted login<br/>login_hint = handle or DID<br/>(first load or reload)"] --> E{"Fewer than 2 automatic codes<br/>sent to this account<br/>in this 10-minute window?"}

    E -- yes --> S1["Send code automatically"]
    S1 --> CP["Check your email<br/>(masked address)"]
    E -- no --> EF["Email form<br/>'We recently sent codes to ***a.***t@...'<br/>nothing sent"]

    CP -- "Send a new code" --> E
    CP -- "Change email (typed)" --> SH
    EF -- "User types email" --> SH{"Fewer than 5 codes<br/>sent to this email<br/>in this 10-minute window?"}

    SH -- yes --> S2["Send code"]
    SH -- no --> L["'Too many codes for this email.<br/>Wait ten minutes.'"]
    S2 --> CP2["Check your email"]
    CP --> V["Verify code"]
    CP2 --> V
    V --> CON["Consent page"] --> OK["Signed in"]

    classDef auto fill:#fde68a,stroke:#b45309,color:#000
    classDef shared fill:#bfdbfe,stroke:#1d4ed8,color:#000
    class E,S1 auto
    class SH,S2 shared
```

An email `login_hint` skips the code when the email belongs to exactly one
active account that this browser signed in to recently, as the provider does
for a handle hint. If the app was already approved and no `prompt` is set, the
user goes straight back to the app; otherwise they see consent. In every other
case a code is sent: the email is shared by several accounts (inactive ones
count), the sign-in is not recent, `prompt=login` or `select_account` is set,
or the lookup fails.

The provider request's `login_hint` and any selected-account hint both remain binding
across authentication and flow restart; current account binding is checked before
device membership is refreshed. Security-revocation flows invalidate all Better
Auth sessions for a DID's shared user. Ordinary verified email changes instead
preserve sessions on the previous user while atomically moving only the selected
DID binding to the verified destination user; sessions are not migrated to that
user. OAuth and account data remain DID-scoped.

### Client trust and signup consent skip

Entryway is the authorization server for every PDS behind it, so client trust is
one Entryway-wide list. A PDS's own `PDS_OAUTH_TRUSTED_CLIENTS` is not consulted.
When neither `OAUTH_TRUSTED_CLIENTS` nor `trustedClientIds` in the service config
file is set, only the primary client (`<clientUrl>/client-metadata.json`) is
trusted. Setting `OAUTH_TRUSTED_CLIENTS` replaces both, so list every client that
must stay trusted, including the primary one; an empty value trusts no client.

A newly created account skips consent (ePDS parity) only when the client is
trusted and the client's metadata document contains `"epds_skip_consent_on_signup": true`. As in ePDS,
`prompt=consent` does not override that opt-in. If checking the skip fails,
including a metadata read failure, consent is shown instead. A failure while
issuing the authorization code itself happens after the sign-in is claimed, so
the user restarts from the app. A skip records the granted scopes.

A returning account that signs in with a code, or picks an account in the
chooser, always sees consent, as it would after a stock PDS sign-in page, even
when the client already holds every requested scope. Consent is skipped for a
returning account only without any Entryway page: provider silent sign-on
(`prompt=none`, or a handle or DID hint matching one fresh remembered session),
or the email-hint sign-on described above. The email-hint sign-on uses the stock
provider policy (`checkConsentRequired`): the client must already hold every
requested scope, `prompt=consent` is absent, and an untrusted public client never
qualifies; Entryway checks that itself and does not rely on the provider
rewriting the stored prompt. The decision is repeated on the grant read inside
the authorization transaction, so a grant revoked in connected apps meanwhile
shows consent instead.

For maintainers, remembered authorization runs in an AsyncLocalStorage
`runAuthorization` context. Under the shared authority transaction (SQLite
`BEGIN IMMEDIATE` or the PostgreSQL transaction advisory lock), it pairs the
membership and grant reads with the account and client approval generations.
That pairing prevents an older grant from being associated with a newer
version. Before publishing a code, the store checks the same membership ID,
generations and requested grant scopes. Request deletion uses the same lock as
update and consumption, preventing a delayed update from recreating it.

For maintainers, one authorization request keeps one active attempt: admission
records the entry owner, device and flow id, and replacing the flow retires the
previous one and rebinds the same request instead of starting a new attempt.
Reopening the authorization URL resumes that bound flow — consent, account
choice or signup — without sending another code. If the bound flow no longer
exists, for example after account revocation, the same browser starts a new
attempt for the request instead. Choosing another mailbox
answers with a redirect to the same entry and always requires fresh mailbox
proof, so a reload cannot act on a retired flow id.

The separate `runExchange` context carries the consumed code's DID, client and
approval generations across provider awaits. Token insertion checks those
generations atomically: grant revocation invalidates a consumed or published
code, including after fresh consent. Device-forget blocks a pending remembered
authorization but does not invalidate an already-published code. Provider
validation remains in place. Failed authorization inside the outer transaction
also rolls back the provider's request deletion. An expired request reopened by
the browser that started it is deleted and answered with an `access_denied`
callback to the client. Any other browser is refused without a callback, and the
row is left in place, so the stored request parameters are released only to
the browser that began the attempt.

For operators upgrading a fleet, old codes without an approval version fail
closed and clients must restart authorization. Legacy memberships without an ID
can match as null while still present; old nodes can reinsert such rows without
the new membership identity guarantee. Complete the upgrade on all serving
nodes. During a mixed rollout clients can see `invalid_request` at code publication or `invalid_grant` at redemption and need to restart authorization.

| Setting                 | Values and behavior                                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `OAUTH_TRUSTED_CLIENTS` | Comma-separated https client metadata URLs; replaces the config-file list and the primary-client default; `""` trusts none |

Invalid values fail startup with `InvalidOAuthClientPolicy` and never echo the value.

Confidential clients also supply client authentication where required.
The account page distinguishes ending a browser session, forgetting device membership,
and revoking application access. Revocation effects must be explicit, including outstanding access-token lifetime.

Account settings use request-carried DID selection. A verified identity with one
binding keeps the existing direct path; with multiple bindings, `GET /account`
shows a chooser and does not select one implicitly. `POST /account/select`
checks CSRF, rechecks the live binding, then
redirects to `/account?did=<selected-DID>`. The query value is untrusted and
is revalidated with `accountAccess.requireBoundAccount` on every selected page
request. Every settings action carries the DID; duplicate or conflicting
selectors are rejected. The DID does not persist selection authority: tabs
remain independent, while a revoked session or unbound DID cannot reuse an old
form or fall through to a sibling account. Settings and email proofs use only the selected DID. Browser app-password creation rechecks the selected DID's binding inside the credential transaction, so a mailbox change committed meanwhile cannot attach the new credential to a sibling account. No account
schema or persistent selection state is added.

The account console presents an overview and separate Account, Devices, Apps,
and About views, following the information architecture of the [stock PDS
account UI](https://github.com/bluesky-social/atproto/tree/main/packages/oauth/oauth-provider-ui/src/routes/account/u/%24accountId).
Account owns identity, recovery, lifecycle and enrolled data-server actions;
Devices owns browser sessions and remembered devices; Apps owns application
grants, sessions and app passwords. Links and action destinations retain the
selected DID. Completed sign-outs and changes that invalidate the session return
to sign-in instead of assuming that account access remains available.

### Confirm it's you

Sensitive account-console actions need a recent browser session: one that signed
in, or last confirmed it's you, within ten minutes (`isRecent` in the shared
security primitives). Every action needs one unless `noRecentLogin` exempts it,
so a new action is protected by default.

| Rule                   | Actions                                                                                                                                                                                             | Why                                                                                                                                                                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Needs a recent session | `password-set`, `password-remove`, `app-password-create`, `backup-request`, `backup-confirm`, `backup-remove`, `status`, `migration-confirm`                                                        | The others have no proof of their own: a backup email can recover the account, an app password is a long-lived credential and `status` can deactivate or reactivate the account. `migration-confirm` contacts the target PDS before it checks its code, and continuing a saved migration checks no code at all |
| Own primary-email code | `email-request`, `email-update`, `email-confirm`, `delete`, `delete-confirm`, `migration-request`                                                                                                   | Each flow requires a code sent to the primary email before anything changes, the same proof a confirmation asks for                                                                                                                                                                                            |
| Never asks             | Viewing the settings page, `handle`, `revoke`, `grant-revoke`, `oauth-session-revoke`, `legacy-session-revoke`, `browser-session-revoke`, `browsers-revoke`, `device-revoke`, `app-password-revoke` | Revocations only reduce access. An OAuth app with the handle permission can already change the handle                                                                                                                                                                                                          |

A flow that sends its own primary-email code skips the recent-session check,
so the user enters one code rather than a confirmation code followed by the
flow's own code:

```mermaid
flowchart TD
  A[User chooses an action] --> B{Sends its own<br/>primary-email code?}
  B -- yes --> F[Enter the flow's code]
  B -- no --> C{Never asks?}
  C -- yes --> G[Change is made]
  C -- no --> D{Signed in or confirmed<br/>within ten minutes?}
  D -- yes --> G
  D -- no --> E[Confirm it's you:<br/>enter a reconfirm code]
  E --> G
  F --> G
```

Changing or removing a password does not ask for the current password: a
passwordless account has none, and the recent session is the proof. Deletion
still asks for the password of an account that has one.

The settings page shows each gated change as a button, such as "Change account
password" or "Manage recovery email". The check runs when the user chooses a
change, not when the settings page loads, so a page left open still asks at the
right time. Each button opens a protected page,
`GET /account/manage/<page>` (`password`, `app-password`, `recovery`,
`status`), mounted with `mountProtectedPage`. A recent session sees the form at
once. Any other session sees "Confirm it's you" with a "Send code" button;
opening the page sends nothing.

- `POST /account/confirm/start` emails a one-use eight-digit `reconfirm` code to
  the primary email. It accepts only a mounted page name or `settings` as the
  return target.
- `POST /account/confirm` checks the code, records the confirmation and redirects
  to the protected page, where the user makes the change.
- A gated change submitted after the window (for example, a form left open) is
  not made. The console answers `403` with the same "Send code" step, pointing
  back to the page that owns the action; `migration-confirm`, which no page
  declares, returns to account settings. Nothing the user typed is stored or replayed.
- A confirmation lasts ten minutes and belongs to its Better Auth session;
  signing out or revoking the session ends it. No other proof counts as one.
- Each protected page declares the gated actions it owns
  (`mountProtectedPage(name, { actions, render })`); a stale submission returns
  to that page.
- Multi-node deployments need synchronized clocks: a confirmation time recorded
  ahead of the node that checks it does not count, and the user is asked again.
- The code expires after ten minutes and allows five guesses. "Send a new code"
  replaces it, and a newer request from another tab supersedes it.
- Another session, user or account gets `InvalidToken` without spending guesses.
- Every code, including re-sends, uses the existing five-per-ten-minutes mailbox
  budget.
- The challenge carries only the session, user and return page. Direct callers
  of the security primitives still get `403 ReauthenticationRequired`. No
  schema, secret or setting is added.

## 6. PDS integration and fleet lifecycle

Maintain a protocol matrix for every applicable Entryway hook and XRPC method.
Record the serving host, credential type, request/response schemas, error behaviour and side effects.
Include PDS callbacks, handle resolution, account lifecycle, identity operations and scope references.
Reference source and tests define the contract; endpoint presence does not prove conformance.

### Operator onboarding

The Entryway operator supplies the configuration that the PDS operator must apply
before Entryway may effectively associate that PDS. Reuse the
[Rust onboarding process](reuse-assessment.md#operator-onboarding-reference),
adapted to unchanged reference PDS support:

1. Supply the Entryway URL, DID, JWT verification public key and PLC rotation
   public key: `PDS_ENTRYWAY_URL`, `PDS_ENTRYWAY_DID`,
   `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` and
   `PDS_ENTRYWAY_PLC_ROTATION_KEY`. These are public configuration values, not
   private signing keys. Additional recovery settings depend on the supported
   PDS profile; Rust-only peer-secret settings are not requirements here.
2. The PDS operator applies that configuration and restarts the PDS. A record
   staged before this step must stay disabled and unassociated.
3. Verify the live PDS identity against the intended DID and its protected-resource
   identifier and issuer at both endpoints. For unchanged stock PDS, the required
   callback check is an authenticated admin read from Entryway to the PDS using
   the outbound credential for that host revision. This does not establish a
   PDS-originated callback.
4. Only after configuration and verification may Entryway associate the PDS and
   make it eligible under the separate placement policy. Failed or incomplete
   verification must not activate an association or admit new placements.

Protected registry staging, public trust export and outbound checks are available.
For a fresh authority, a global administrator can separately
record the PDS operator's empty-stock configuration confirmation and associate
the exact checked revision with placement disabled. Inbound use remains unobserved;
the attestation does not grant inbound authority. Whole-PDS conversion additionally
needs its [account and custody import](data-custody.md#5-migration-and-whole-pds-joining);
it does not waive this gate or permit early effective association.

An associated host changes only by a successor revision: stage-successor, apply on
the PDS, the stock check, then promote. A mode change of `stagedIncomingMigration`
rests on the operator's declaration (`modeDeclared`); Entryway re-runs the stock check
and performs no test write. The PDS is run by the Entryway operator or by an
independent trusted operator; the global administrator runs every registry command
and there is no narrower credential tier. Procedures and limits are in the
[database guide](database.md#changing-an-associated-host).

### Registry lifecycle

The registry lifecycle is operator controlled:

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryTextColor":"#172B4D","lineColor":"#45556C","edgeLabelBackground":"#FFFFFF","fontFamily":"Arial"}}}%%
flowchart LR
  configured["PDS configured<br/>Supplied settings applied and restarted"]
  registered["Associated after verification<br/>Not yet eligible for placement"]
  enabled["Enabled<br/>Accept new placements"]
  draining["Draining<br/>No new placements; accounts stay"]
  retired["Retired<br/>Retain required history"]
  configured -->|"Verify outbound identity and attest configuration"| registered
  registered -->|"Operator enables healthy host"| enabled
  enabled -->|"Operator stops new placement"| draining
  draining -->|"No placements, transfers or retention blockers"| retired
  draining -->|"Operator cancels drain"| enabled
  classDef blue fill:#DBEAFE,stroke:#315582,color:#172B4D,stroke-width:2px;
  classDef mint fill:#DCFCE7,stroke:#32694D,color:#172B4D,stroke-width:2px;
  classDef peach fill:#FFEDD5,stroke:#8A5A2B,color:#172B4D,stroke-width:2px;
  classDef violet fill:#EDE9FE,stroke:#65538A,color:#172B4D,stroke-width:2px;
  class configured,registered blue;
  class enabled mint;
  class draining peach;
  class retired violet;
```

Health is a separate observation from lifecycle state.
An unhealthy enabled PDS must not receive new placements.
A planned drain assumes a readable source. Disaster recovery requires a separate restore procedure.
An associated host in any lifecycle except retired accepts a successor revision;
promotion keeps its lifecycle and association.
Hosts leave service only by retirement; there is no host configuration file to edit.

Placement and operator override: selection is deterministic, by configured order
then host id, among enabled, healthy, trusted hosts. A signup may name a host (the
signup form's `pdsId`, or `pdsId` in XRPC `createAccount`); an ineligible requested
host is refused with `PdsLifecycleIneligible`, never redirected. `pdsId` is a
user-supplied field accepted for any eligible host; app-to-host mapping is later work.
No drain is needed for a restart, upgrade or mode change; a mode change is refused
while the host has unfinished work (see the
[database guide](database.md#changing-an-associated-host)).

## 7. Current baseline and delivery gaps

Reuse provider wiring, OTP integration, atomic account/DID invariants, indexed device lookup,
PDS call sequences, journals, branding, mail ports and regression scenarios.
Keep shared contracts narrow while features own their operation bodies.

Still required: joining-PDS association import, full ePDS production
consent/freshness parity, complete XRPC adapters,
production email delivery,
implementation of the approved custody
model and public-protocol migration. The [Drizzle database boundary](database.md) provides asynchronous authority
transactions. [Shared operation ownership](shared-operations.md) implements durable
account/PDS admission, execution fences, operator-verified uncertain-write recovery,
mail attempts and authentication ordering. [Deployment lifecycle](deployment-profiles.md)
provides readiness/draining and three profile controllers. Reference reconciliation
(TECH-689), conversion and complete production qualification remain separate work. The
[implementation assessment](implementation-assessment.md#known-limits) records
remaining limits, including moderation and the credential-lifetime defect.
The typed external workflow is invoked by the synthetic harness; managed account moves live in pds-migration.
The existing fixture proves useful mechanics but uses its own source-control API.

See [data and custody](data-custody.md) for actual cutover ordering and unresolved decisions.
No current build, runtime or conformance result is asserted by these diagrams.

## Resilience and shared state

Request balancing must preserve one issuer and consistent signing configuration.
Multi-node application instances use PostgreSQL for shared durable account,
authentication and operation state. A single-node deployment can use SQLite or
PostgreSQL; the [database guide](database.md) describes bounded restart and restore
checks. SQLite is not a multi-node failover store. Configuration
must reject SQLite in multi-node mode. Each deployment profile must state database
availability, readiness, draining, worker ownership and recovery behavior explicitly.

A worker must claim an operation durably before issuing external side effects.
Versioned updates and bounded ownership prevent another instance or a stale worker
from completing the same transition. A lost SMTP acknowledgement can still mean
mail was delivered; do not promise exactly-once delivery. PDS/PLC outcomes must be
observed before retrying ambiguous mutations. For an unacknowledged mutable PDS
request, observation also requires evidence that the old dispatcher cannot resume
and that old upstream work has completed or been drained. A matching status read
or expired lease alone never clears its durable pending admission; see the
[operator recovery contract](shared-operations.md#supported-operator-recovery).

A complete outage of this shared authority disrupts login, refresh, signup and
account operations delegated to Entryway across its associated PDS instances.
PDS-local operations with already-issued valid tokens may continue only while
the PDS can satisfy their authentication, scope, account-state and expiry checks
without calling Entryway. This is not a blanket repository availability promise;
see [outage boundaries](deployment-profiles.md#shared-authority-outages).

Balancing Entryway requests does not relocate a repository or replicate PDS data.
PDS placement, drain, transfer and disaster recovery retain their own authority,
data-integrity and recovery requirements.

## Open design decisions

The onboarding order and isolated-deployment model are settled above. Remaining
work covers conversion and recovery qualification and reference reconciliation
(TECH-689). Delivery details are maintained in
the [Linear project](https://linear.app/hypercerts/project/epds-entryway-888a35a63fe4) and [project document](https://linear.app/hypercerts/document/m1-acceptance-matrices-epds-parity-protocol-and-migration-196f21e01e71).
There is no deferred inter-Entryway discovery-router requirement. These decisions
do not authorize reference PDS changes. See [implementation assessment](implementation-assessment.md) for source-grounded
work required by the current architecture.

# Entryway architecture

This document describes Entryway's system architecture, vertical feature boundaries, authentication flows, fleet lifecycle, and resilience model. It distinguishes implemented behavior from open delivery gaps.

Read this alongside [Data model, identity custody, and migration](data-custody.md), [Reuse assessment](reuse-assessment.md), [PDS registry operations](pds-registry.md), and [Testing Entryway](testing.md).

## Purpose and fixed boundaries

Entryway serves as an account authority and OAuth authorization server for multiple Bluesky reference Personal Data Server (PDS) instances. It integrates ePDS email one-time passcode (OTP) authentication within the supported Entryway boundary, preserves ePDS login behavior, and provides a styled account console.

The service adheres to the following fixed boundaries:

- **Protocol compliance.** Entryway must meet applicable ATProto, OAuth, and XRPC contracts. Migration compliance requires standard public endpoints and normal account credentials, without operator database edits or private fixture APIs. Existing unmodified tools may exercise those contracts; no specific tool or version is mandatory, and versions are recorded only for reproducibility.
- **Unchanged PDS and upstream OAuth provider.** Reference PDS hooks, lexicons, and tests define the integration contract. Entryway does not fork or patch the PDS; every sandbox PDS runs the one stock image recorded in `tests/atmosphere/pds-release.json`. Better Auth supplies browser authentication and email proof without replacing the upstream ATProto OAuth provider.
- **Scope boundaries.** Google and GitHub OIDC remain future roadmap items excluded from initial delivery. Scaling, request balancing, failover, recovery, backups, and explicit transaction boundaries are in scope.
- **Database foundation.** Persistence uses SQLite and PostgreSQL through Drizzle ORM pinned to `1.0.0-rc.4`, with asynchronous operations and shared authority transactions. Single-node deployments accept SQLite or PostgreSQL; multi-node deployments require PostgreSQL. For configuration and schemas, see [Database configuration and contracts](database.md). Shared account, mail, and authentication work coordinates through [Shared account operation ownership and recovery](shared-operations.md), and bounded readiness, draining, and replica checks are defined in [Deployment lifecycle](deployment-profiles.md).
- **Fresh-state initialization.** Schema initialization starts from fresh state with no backward-compatibility layer or automatic conversion from older layouts. Public account migration and conversion of an existing ePDS deployment remain separate product requirements.

## System overview

One deployment represents one Entryway authority whose application replicas share a canonical issuer, signing configuration, and account and authentication state. Separate organizations run isolated Entryways with separate authority, custody, and state. Inter-Entryway federation, shared login, and an email-discovery router are not required, while public ATProto and OAuth discovery, endpoint compliance, and standard migration between hosts remain supported.

Fleet registration, placement, existing-stock PDS onboarding and account import, host draining, retirement guards, host-reference decoding, retention release, successor revisions, and credential rotation are implemented (see [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds) and [Drain and retire a host](pds-registry.md#drain-and-retire-a-host)); undecoded product tables such as incoming arrivals and external imports fail closed. Existing ePDS deployment conversion and independent public-protocol migration qualification remain incomplete.

Inside each application instance, Entryway hosts the account console, vertical features, Better Auth, and the ATProto OAuth provider; feature boundaries do not require separate microservices. Each PDS instance owns repository data and private repository signing keys, which remain distinct from PLC rotation authority. The custody model uses an Entryway hot PLC key, an operator offline recovery key, and an optional user recovery key. Adoption preserves valid existing PDS rotation authority within PLC rules, and a PDS rotation key that the operator provides on the server and names by reference lets Entryway add its own keys to imported accounts and then delete its stored copy (the operator removes the source) (see [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds)), and normal departure can replace former host authority with valid destination keys. For priority and exit limits, see [Custody boundaries](data-custody.md#custody-boundaries).

The following diagram illustrates interactions across browsers, OAuth clients, Entryway replicas, the authority database, PDS instances, the PLC directory, and email transport. Persistence for Better Auth and the OAuth provider is grouped under the database boundary for readability; arrows represent service interactions rather than direct permission to read another component's tables.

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

## Feature ownership

Every application instance runs the same vertical features. Each feature owns its user or operator operation, HTTP and XRPC handlers, server-rendered pages, and co-located tests. The following table summarizes each feature's responsibilities.

| Feature | Owns |
| --- | --- |
| `email-login` | Email proof, login flow, and browser-session ending |
| `account-registration` | Reservation and provisioning, signup proof, invitations, and signup page |
| `account-settings` | Email, backup, and password changes, status, and account summary |
| `account-deletion` | Deletion proof, scheduled deletion, operator deletion, and durable PDS deletion completion |
| `handle-change` | Handle validation, proof of own domains, PLC publication, and PDS callback |
| `account-recovery` | Backup proof, replacement email recovery, and setting an unconfirmed email with the main password |
| `oauth-authorization` | Provider configuration, authorization and consent, and scope references |
| `connected-apps` | Grants, device memberships, browser sessions, and app passwords |
| `pds-migration` | Existing-account movement between managed hosts and its proof and progress |
| `pds-registry` | Operator registry routes: staging, checks, association, lifecycle, active drain runs (`drain-start`, `drain-cancel`, `drain-status`), retention release (`release-retention`), successor revisions, and keyring rotation |
| `external-migration` | Mounted public incoming-arrival routes, browser pages, and XRPC surfaces, plus the typed import journal, state machine, and synthetic import orchestration |

Features do not import one another. Short root composition modules (`src/compose-*.mjs`) wire explicit operations together, while shared accounts code owns common facts, validation, and proof primitives. A shared account summary renders feature-owned panels supplied by composition without importing feature internals.

### Server-rendered UI and browser proofs

Browser pages are Svelte 5 components rendered on the server inside Express:

- **Module and rendering isolation.** Each feature exposes its components through one `ssr.ts` module imported as `#entryway-ssr/<feature>`, while shared UI lives in `src/ui`. Express retains routing, cookies, status codes, headers, and redirects. Components receive typed display data, the CSRF token, and the selected DID, and render native HTML forms that work without JavaScript. Binding checks, fresh proof checks, and credential writes stay in feature handlers.
- **Static enforcement and escaping.** The architecture checker rejects components that import database, HTTP, protocol, or account modules, or server packages. Components escape output by default, and `createRawSnippet` combines only markup already rendered by Svelte.
- **Shells and branding.** `src/ui/page.ts` wraps page bodies in a handler-chosen shell: the sign-in shell in three screens (`sign-in`, 497px card; `handle`; `authorize`, 448px card) for `oauth` and `standalone` pages, `settings` (640px), or the full `account` console. Admin and signed-in account screens use the Hypercerts theme: the `settings` and `account` shells always, a `standalone` page when its handler sets `theme: "hypercerts"`. The Hypercerts brand has no dark mode, so its dark values are Entryway's own, in `src/ui/svelte-layout.css`. Sign-in screens are light and use ePDS's class names, so an ePDS `branding.css` applies; the server selects the palette from the validated client ID, and client metadata never alters it beyond a trusted client's own `branding.css`. See [Sign-in screens](#sign-in-screens) for the layout, names, logos and the terms line. Trusted-client `branding.css` can theme the email typo suggestion banner with `--email-typo-bg`, `--email-typo-border`, and `--email-typo-foreground`; each falls back to the page palette, so unthemed clients keep matching light and dark schemes.
- **Email typo guard.** The sign-in email form suggests a correction when the domain is one edit (including one swapped pair of letters) from `gmail.com`, `hotmail.com`, `outlook.com`, `yahoo.com`, or `icloud.com`. A small script, which the page that renders the form appends under that response's script nonce, shows the suggestion and holds the form until the person accepts the corrected address or keeps their own; the server never corrects an address. Without scripts the form submits as typed. Pages that ship script draw a nonce with `newScriptNonce()` (`src/ui/page-script.ts`), append each `scriptTag`, and pass the nonce as `scriptNonce` in the page policy (`pageForFlow` takes it as a trailing option); the decision to emit a script is never inferred from rendered markup.
- **Emailed proof forms.** Browser forms for emailed account proofs carry the opaque challenge ID in a hidden field separately from the visible code and combine them server-side; the server never infers a selector by searching for a code. The primary-email change flow serves as the reference for browser-only proof issuance, while default protocol and XRPC proof-token behavior stays unchanged.

Changes to shared transaction contracts, browser identity, signing custody, and schema initialization require coordinated review. For enforceable source rules, see `AGENTS.md`.

## Three boundaries

Entryway keeps interchangeable port-and-adapter abstractions limited to three boundaries. The following table lists each port and its concrete implementation.

| Boundary | Port | Implementation |
| --- | --- | --- |
| Browser authentication | Normalized verified identity and session operations | Better Auth |
| Mail sending | Deliver a fully formed message | SMTP |
| Database | Focused asynchronous readers and atomic state operations | Drizzle ORM `1.0.0-rc.4` with fresh SQLite and PostgreSQL schemas; single-node accepts either backend, multi-node requires PostgreSQL; production qualification remains separate |

PDS, PLC, OAuth provider, and signing operations remain concrete modules without parallel port hierarchies. OAuth provider state storage belongs under the database boundary. Mail templates, retries, and expiry stay in concrete delivery logic, backed by persistent outbox contracts in the database layer.

### Source layout and authority transactions

Start feature work in `src/features/<feature>/`. `src/main.mjs` owns startup, shutdown, and background workers; `src/app.mjs` owns middleware and route ordering; `src/compose-*.mjs` assembles features; and `src/http` and `src/ui` hold shared HTTP and UI helpers.

The database boundary serializes fresh schema initialization and checks the dialect asset hash recorded in `schema_identity`; Better Auth does not run independent schema mutations. The build emits `dist/src`, and preserved `.mjs` ownership is inventoried in [source-ownership.json](source-ownership.json). TypeScript code uses strict mode; preserved `.mjs` modules are outside strict TypeScript coverage.

For maintainers changing placement storage, `accounts.hosting_generation` is a fresh-schema SQL counter scoped to a DID. A settled host change or public return advances it; account edits, deactivation, reactivation, and same-host revision promotion do not. It is not a wire field, and indexed SQL status remains authoritative. The internal `departed` status and the `(did, hosting_generation)` departure and hold tables (`account_departures`, `account_departure_holds`) are settled only through the internal settlement adapter in `src/database/drizzle/account-departure.ts`, composed in `src/compose-accounts.mjs`. A departed account may later return to Entryway via the staged incoming-arrival pathway (which advances `hosting_generation` and preserves historical departure receipts on earlier generations). The adapter accepts only the construction-time verifier's one-use admission bound to fresh DID ownership and is invoked via operator on-demand reconciliation (`POST /admin/reconcile` with optional `{ did }`), the host-drain pre-check, and the debounced opportunistic auth-path observer (automatic triggers defer transient partial-move states instead of persisting sticky holds). A committed settlement retains a bounded evidence projection and references to host revisions, custody, and operations. It cuts off local DID authority in that same transaction; an already-settled current generation is read from its receipt, without running verification or cutoff again. A departure qualifies only when every successor of the move names none of the managed or pre-move verification keys the account held on the managed host (its KEM key included; attributed user rotation keys may remain in `rotationKeys` only) and no endpoint of the managed fleet. The reference proof reads a receipt with the settlement that wrote it and decodes either the cooperative signature operation or the verified user-key-signed move; the receipt and the departed account's row name the source host as a retention reference (or placement when returned to the same host), and active holds name it as a placement reference. Custody history that these decoders do not account for still fails closed for every host. Settlement does not invalidate a remotely verified PDS access token.

The database account-authority helper isolates pinned Better Auth schema knowledge. Email authority, claims, identity mappings, and invalidation commit inside one atomic transaction with rollback contracts. Because PostgreSQL requires asynchronous operations, callers must await completion without splitting the authority transaction across unrelated provider calls. Browser authentication proves browser identity only; PLC custody and DID authority remain separate.

The architecture checker resolves real imports—including TypeScript and `.mjs` aliases, dynamic imports, and `require`—and rejects extra ports, raw SQL, SMTP, or Better Auth access outside owned boundaries, cross-feature imports, runtime cycles, and impure rule modules.

### External migration and incoming arrival surfaces

The `external-migration` feature owns both the mounted public incoming-arrival surfaces and the synthetic import harness:

- **Mounted public surfaces.** Browser pages, strict JSON endpoints, and tool-facing XRPC surfaces selected by the `Entryway-Arrival-Code` header are registered explicitly through `src/compose-incoming-arrival.mjs` and `src/app.mjs`. Cookie-less tool resolution uses the arrival code to select the arrival and its saved user. For route details, see [Mounted surfaces and pending guard](incoming-migration.md#mounted-surfaces-and-pending-guard).
- **Synthetic harness references.** Synthetic source migration clients and signers live in `tests/fixtures`. The external-import service retains two explicit type-only references to those fixture classes for the managed synthetic harness; those imports are erased at runtime and do not constitute a public source implementation.
- **Authorization and custody rules.** Standard PLC confirmation, signature, and publication authorize individual incoming migration. Destination email proof binds login separately and may use a different email address from the source. Whole-PDS joining imports established DID-to-email associations. Neither path adds a bespoke ownership proof or lets email matching alone establish DID authority.
- **Client-managed transfer contract.** The migration client owns record and blob transfer, state verification, and activation timing. Entryway guards activation using canonical identity and custody, placement, saved-user binding, backend state, and durable operation ownership. Entryway does not certify a final source head or complete inventory, nor does it provide a global verification-to-activation write barrier; concurrent or later source writes can miss the transfer. For protocol details, see [Incoming migration protocol flow](incoming-migration.md#protocol-flow).
- **Staged versus stock backend cutover.** Staged-capable backends—qualified in the staged test profile on the recorded reference image, which includes upstream PDS PR #5831—create a deactivated repository under the existing DID so the source signs the final PLC move after transfer verification (see [Stage the transfer before moving the DID](incoming-migration.md#stage-the-transfer-before-moving-the-did)). Standard stock backends use early cutover followed by deactivation. Both paths share the same pending-account and operation-recovery guards.
- **Pending guard, credentials, and recovery.** A pending arrival is currently blocked by `assertNoMigration`, the `provisioning` status, and explicit predicates and action names in `src/accounts/pending-arrival.ts` (currently wired through one enforcing caller; consolidating into a single enforced guard remains follow-up work). One activation operation serves the saved user, an authorized client, and the stock PDS's forwarded `activateAccount`. Tracked credentials use existing legacy token families, so a stock PDS continues accepting an already-issued access token until its five-minute expiry after recovery; ordinary refresh and activate run one family lookup first. Operator recovery over HTTP reaches acknowledged activation receipts through the `arrival:<did>` resource. Full stock-PDS public journey and recovery qualification remain open.

## Login and application authorization

A browser signs in with an email code. Entryway then resolves the account bindings of the verified address: zero associated DIDs (`unbound`) go to the handle page and a new account, one binding (`single`) continues directly, and several bindings (`selection-required`) show an explicit chooser. On a device that remembers accounts, `/oauth/authorize` shows those accounts first and a fresh one needs no code (see [Choosing an account](#choosing-an-account)). Established bindings come from Entryway account registration, confirmed incoming migration, or `existing-stock` PDS import (confirmed PDS emails bind on import). Unconfirmed PDS emails remain unbound by default and are refused with `account-requires-repair`; only an operator attestation with `trustUnconfirmedEmails: true` binds them at import. Any association absent from `account_bindings` cannot sign in via Email OTP; the resolver never chooses an account from an email match alone. For identity rules, see [Account identity and ownership](data-custody.md#account-identity-and-ownership).

Freshness and consent follow explicit policies:

- **Remembered devices.** A remembered device stays fresh for seven days. Stale device authentication returns to email OTP for the selected DID, and the check revalidates the live DID binding before refreshing device membership.
- **Authorization-code replay.** Exchanging an already-used authorization code fails with `invalid_grant` and revokes the session issued for that code. As in the stock OAuth provider, the replay does not sign the browser out: a fresh remembered device can authorize again without a new email code.
- **Sensitive console actions.** Account-console changes enforce a separate ten-minute freshness rule on the Better Auth session, renewable via email code (see [Confirm it's you](#confirm-its-you)).
- **Consent skips.** Client trust uses one Entryway-wide list. Consent is skipped only through the opt-in [signup consent skip](#client-trust-and-signup-consent-skip), provider silent sign-on, [email-hint sign-on](#email-hint-sign-on), or a remembered account with a fresh session when the existing approval policy allows it ([Choosing an account](#choosing-an-account)). Local public and confidential client tests verify hint acceptance, seven-day freshness, and consent behavior; full ePDS production parity remains open.

The following sequence diagram traces an OAuth authorization flow from Pushed Authorization Request (PAR) through the account chooser or email code verification, consent when it is required, token exchange, and DPoP-protected PDS access.

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryTextColor":"#172B4D","lineColor":"#45556C","actorBkg":"#DBEAFE","actorBorderColor":"#315582","actorTextColor":"#172B4D","signalColor":"#45556C","signalTextColor":"#172B4D","noteBkgColor":"#FFF1D6","noteTextColor":"#172B4D","noteBorderColor":"#8A5A2B","activationBkgColor":"#EDE9FE","activationBorderColor":"#65538A","fontFamily":"Arial"}}}%%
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
  alt The device remembers accounts
    E-->>B: Account chooser
    B->>E: Choose an account
    alt Fresh session and an approval can be reused
      E->>E: Skip the code and consent (priorConsentSkip)
    else Fresh session, consent needed
      E-->>B: Consent page
      B->>E: Approve or deny
    else Stale session
      E->>A: Send a code to the masked address
      B->>E: Enter the code
      E->>A: Verify the code
      A-->>E: Verified email and email-level browser session
      E-->>B: Consent page
      B->>E: Approve or deny
    end
  else No remembered account
    B->>E: Enter email
    E->>A: Request and verify email OTP
    A-->>E: Verified email and email-level browser session
    E->>E: Resolve DIDs from established email associations
    alt No associated DID
      E-->>B: Choose your handle
      B->>E: Create the account
    else One associated DID
      E->>E: Select the associated DID directly
    else Multiple associated DIDs
      E-->>B: Show associated accounts
      B->>E: Explicitly choose a DID
    end
    E-->>B: Consent page, unless consent is skipped
    B->>E: Approve or deny when consent is required
  end
  E->>E: Resume the request with the selected DID and PDS placement
  Note over B,E: Complete account authentication and apply freshness policy
  E->>E: On success, establish selected-DID session
  E-->>C: Authorization callback with code, state and issuer
  C->>E: Exchange code with PKCE and DPoP
  E-->>C: DPoP-bound tokens and subject DID
  C->>C: Verify returned identity and discovery chain
  C->>P: Scoped XRPC request with DPoP proof
  P-->>C: Account or repository result
```

The Better Auth session proves email identity only; it does not select or authenticate a DID. The email chooser differs from the OAuth device-account picker: it appears only after OTP verification and binds the pending flow to that verified browser identity. Submitting a choice re-reads live bindings, requires a bound DID, and scopes consent to that DID while preserving the original PAR, client, and requested scope. Until consent is approved or denied, the verified session can switch to another bound DID from the consent page (Back goes to `/auth/choose`), and consent applies only to the latest choice. Stale selected accounts re-enter the visible email-OTP flow.

### Sign-in code policy

Administrators set the shape of emailed sign-in codes on **Clients & Settings** (`/admin/clients`) or through the `updateRuntimeSettings` XRPC procedure, not through environment variables:

- **`otpLength`.** An integer from 4 to 12. The default is 8.
- **`otpCharset`.** `numeric` (digits, the default) or `alphanumeric` (upper-case letters and digits). Typed codes are matched case-insensitively.

Entryway reads both values each time it issues a code, so a change applies to the next code without a restart. An invalid or missing value falls back to the default, and the Admin interface rejects values outside these rules. The code page and the incoming-migration code field render the live policy, and a small script (see [Server-rendered UI and browser proofs](#server-rendered-ui-and-browser-proofs)) drops disallowed characters and spreads pasted codes. Codes already sent stay valid under the policy they were issued with, because verification compares the stored code and never checks its length; a code page re-rendered after a change uses the new limits. Recovery, account-confirmation and other account-proof codes keep their fixed eight-digit format, which the `<challengeId>.<code>` proof token used by XRPC callers depends on.

### Handle domains

Administrators set the hosted handle domains on **Clients & Settings** (`/admin/clients`) or through `updateRuntimeSettings` under the key `serviceHandleDomains`, an array of one to 20 lowercase domains with a leading dot:

- **Stored value, then environment.** The effective list is the stored value when it is valid, otherwise `SERVICE_HANDLE_DOMAINS`. Clearing the field deletes the setting and returns to the environment value.
- **Read on each use.** There is no cache and no polling worker. Every node shares the database, so all nodes agree at once and a change needs no restart.
- **A domain in use cannot be removed.** A change that drops a domain refuses with `409 HandleDomainInUse` when an account that is not `deleted` or `departed` holds, or has claimed, a handle of exactly one label under it. An own-domain handle directly under a domain that is added later counts as use too. The message names the PDSes, and the handles when fewer than five accounts use the domain. The check runs just before the write, so a sign-up that already read the old list can still finish just after a removal. Changing `SERVICE_HANDLE_DOMAINS` is not checked. A handle that its DID already holds, or has claimed in a pending change, stays valid whatever the list says, and handle resolution reads the account table, not the list.
- **First domain is the default.** Sign-up shows it as the suffix of a bare name. The form and `/auth/check-handle` carry the domain their page displayed, and the server uses it only while it is still hosted; otherwise the form is shown again and nothing is created.

### Reserved handles

Administrators set the reserved handles on **Clients & Settings** or through `updateRuntimeSettings` under the key `reservedHandles`, an array of up to 500 lowercase labels:

- **Default and override.** Unset uses the built-in default list of common infrastructure, mail, and service labels: `admin`, `api`, `app`, `auth`, `autoconfig`, `autodiscover`, `bounce`, `dns`, `entryway`, `ftp`, `imap`, `login`, `mail`, `mx1`, `mx2`, `ns1`, `ns2`, `oauth`, `pds`, `pop`, `send`, `smtp`, `status`, `support`, `www`, and `xrpc`. A stored list replaces the default, a blank field returns to it, and an empty array reserves nothing.
- **One label, every domain.** An entry is a single label and applies under every hosted handle domain. A handle on someone's own domain, such as `admin.alice.net`, is never affected.
- **Where it applies.** Sign-up, handle change and incoming migration (at preparation) refuse a reserved handle with `409 HandleNotAvailable`, the answer a stock PDS gives. Import never checks the list, and a handle that its DID already holds or has claimed stays valid.
- **Service and DNS host names.** Add the first label of every service host and explicit DNS or mail record under a handle domain, such as `entryway` for `entryway.example.org` or `bounce` for a mail return-path subdomain. An explicit DNS record takes precedence over the wildcard handle record and stops a handle at that name from resolving.

### Handles on a user's own domain

A user can take a domain they own as handle, as on a stock PDS, through `com.atproto.identity.updateHandle` or the account console. Handle changes also accept capital letters (stored in lower case) and deactivated accounts. An administrator's change through `com.atproto.admin.updateAccountHandle` takes the same path under the same rules; the right of the administrator is checked again, and the change recorded, in the transaction that saves the signed change.

- **What counts as an own domain.** Any handle that is not under a hosted domain and has a valid top-level domain. A name under a hosted domain never falls back to a DNS proof: `a.b.users.example.org`, a label shorter than 3 or longer than 18 characters, and a reserved name stay refused whatever their records say. Sign-up offers hosted domains only.
- **Proof.** The domain must name the account's DID: first a DNS TXT record `_atproto.<domain>` with the value `did=<did>`, then a file at `https://<domain>/.well-known/atproto-did` that contains the DID. The lookup is the one of `@atproto/identity` with its default fetch, which refuses private and literal IP addresses, plain HTTP, custom ports, also after a redirect, and answers over 512 KB. The whole lookup has a 10-second limit, because DNS has none of its own. Entryway and every PDS therefore need outbound DNS and HTTPS.
- **The PDS checks first.** After its own lookup, Entryway sends the PDS the `updateAccountHandle` call before publishing anything. The PDS runs all its checks, including a lookup of its own, and refuses last with 400 "Handle does not match DID doc" because the DID document does not name the handle yet. That one refusal is the expected answer and means the PDS will accept the handle once it is published. "External handle did not resolve to DID" stops the change with nothing published, so a DNS answer the PDS has cached cannot publish a handle that locks the account. Any other refusal also stops it, and the caller gets a fixed answer, `400 InvalidRequest` or `409 AccountUnavailable`, without the PDS's text. A 200 means the document already names the handle and is handled as described under Order below. This call is not an external attempt and has no journal.
- **Limit.** Ten lookups per account in five minutes, counted where the lookup happens, so every handle change is covered. Arrival preparation does not use it; the one-time code and its own rate limit bound those lookups. The answer is 429 `RateLimitExceeded`.
- **Order.** Local checks first, including whether the handle can be reserved, so a taken or invalid handle makes no outbound request. Then Entryway checks that it holds a PLC rotation key for the account (409 `AuthorityNotDelegated` otherwise), then the proof. The handle is reserved in the same transaction that records the signed change, so a refused or interrupted change leaves no claim. A signed change is never proven again when it resumes, since its domain may have stopped answering. When the DID document already names the handle, the PDS applies it at the check and Entryway records the change without signing or publishing; repeating the request after a failure completes it.
- **Not checked again.** Entryway does not look at the domain after the change, as on a stock PDS. When it stops resolving, apps show the handle as invalid, and the Bluesky AppView checks again after an hour at the account's next activity. Sign-in by handle keeps working, since it reads the account table.
- **One holder.** A domain that another account on this Entryway holds is refused with `409 HandleNotAvailable`, also when that account is departed or deleted: deletion releases no claim. A user who deletes the account and signs up again cannot reuse the domain.
- **Arriving accounts.** An incoming migration must prove its domain at preparation, by the DNS or HTTPS lookup above and the same handle rules; the PDS is not asked ([Incoming migration](incoming-migration.md)). Import and outgoing migration are unchanged.
- **Resolution.** `com.atproto.identity.resolveHandle` answers only for accounts hosted here. The PDS resolves every other handle itself and never asks Entryway.

### Sign-in screens

Sign-in pages follow the ePDS layout and work without JavaScript; scripts only add feedback. The shell (`src/ui/page.ts`, styles in `src/ui/auth-pages.css`) is light unless a page sets `colorScheme`, and a trusted client's `branding.css` still overrides it. Admin and signed-in account screens keep the Hypercerts theme.

- **Three screens.** `sign-in` (email form, code form), `handle` (choose a handle) and `authorize` (both account choosers and consent). Each is one card with a logo, one heading, one primary button and a "Learn more" popover at the end that opens with the native `popover` attribute.
- **Wording.** The email form is "Sign in" with the label "Email" and the button "Continue" ("Sign in" in handle mode). The code form is "Enter your code", "We sent a N-digit code to <masked address>", one box per character, "Verify", then "Send a new code" and "Use a different email" side by side and "Recover with backup email" under them. The handle page is "Choose your handle" with "Create". Consent is "Authorize" with "Authorize", "Deny access" and "Back".
- **Names.** People see "Certified". "Entryway" stays on Admin screens, in operator mail, logs, code and `data-brand`.
- **Applications.** An application's self-declared name and logo are shown only when it is a trusted client (see [Client trust and signup consent skip](#client-trust-and-signup-consent-skip)). Otherwise the sign-in page names its client ID host, the consent page calls it "An application" (or "An application on your device" for a loopback client), and the Certified brandmark stays. The consent page prints the full client ID as the application's address for every application, trusted or not. A logo must be an `https` URL without credentials; its origin joins the page's `img-src`.
- **Permission size.** The flow keeps the parts of permission sets and space declarations that consent shows, up to 64 KiB. A larger request is refused with `invalid_scope` instead of being shown in part.
- **Terms line.** Only the email form and the `authorize` screens read the [terms links](#terms-of-service-and-privacy-policy-links), and only when set: the email form shows "By signing in, you agree to Certified's Terms of Use and Privacy Policy" under its card, as ePDS does; both account choosers and the consent page offer the two as short links inside the card. The code form, the handle page and notices and error pages never read the setting. A failed read shows the page without the line and logs one line with a stable code and the operation ID.
- **Keyboard and feedback.** Enter in a text field submits the form's primary action. A script under the page's nonce shows the pressed button as busy (its `data-busy-label`) and blocks a second submit; a page restored from the back-forward cache gets its buttons back. Without the script the form simply submits.

### Choosing an account

A device keeps remembering the accounts it signed in to; a sign-in to one stays fresh for seven days, after which a new code is required. The authorization endpoint decides what to show from the device's remembered accounts and the request, in this order:

| Situation on `GET /oauth/authorize` | What the browser shows |
| --- | --- |
| A PAR `login_hint` (a handle or DID) names one fresh remembered session, and the request has no `prompt=select_account` | Consent for that account directly; no "Another account" |
| The device remembers one or more accounts | The account chooser alone: a row per account with its handle (DID when it has none), email and an optional note, then "Another account" and "Cancel" |
| The device remembers no account, or "Another account" | The email form |
| A row with a fresh session is chosen (`/auth/remembered-login`) | No code. Consent is skipped only when the existing approval policy (`priorConsentSkip`) allows: the client already holds every requested scope, no `prompt=consent`, and it is not an untrusted public client. Otherwise the account is bound and the answer is `303` to this entry, which then shows the consent page, so a reload works |
| A row with a stale session is chosen, or the request has `prompt=login` | A code is sent and "Enter your code" shows |
| A typed address has no account, once its code is verified | "Choose your handle", then consent unless the [signup consent skip](#client-trust-and-signup-consent-skip) applies |
| A typed address belongs to several linked accounts | The linked-account chooser; the consent page's Back returns to it (`/auth/choose`) |
| An untrusted public client, `prompt=consent`, or a scope the client does not hold | The consent page, whatever was chosen |

Choosing a remembered account reuses an earlier approval through `priorConsentSkip`, unchanged: no new grant is created and nothing is recorded as accepted that the person did not see. `/auth/another-account` is the one way back to the email form from the chooser, the code form or consent: it discards the unverified code and the address in one transaction, keeps the pushed request and the code counters, and answers `303`; for a standalone sign-in it deletes the flow, since `/login` starts a fresh one. A refused send for a newly typed address shows the email form with that address, never the code form for the old one; a refused send for the address the flow already holds, or a refused resend, keeps the code form.

Restarting an expired sign-in (`/auth/restart`, or `/login`) always shows the email form, even when the browser remembers accounts; an account the person selected stays bound to the restarted flow.

- **Masking.** Chooser rows show the full address for a fresh device session and a masked one when a new code is required. The code form always masks. Masking follows ePDS: the local part keeps its first 0, 1 or 2 characters when it has 1–2, 3–4 or 5+ characters (`al***@example.com`).
- **Codes and limits.** Errors sit between the code boxes and "Verify". A resend shows "Sent! …"; a cooldown or an email budget that is spent states the time left. The single input behind the boxes has `autocomplete="one-time-code"`, the accessible name "Sign-in code" and `data-1p-ignore`.

### Sign-in code mail

`src/mail/templates.ts` writes the mail and the outbox delivers it (see [Durable mail attempts](shared-operations.md#durable-mail-attempts)). The code never appears in the subject of an Entryway-written mail.

- **Layout.** The code stands alone near the top: on its own line in text, centered in a light gray block in HTML, so it copies as the plain code, and no sentence repeats it. Separate paragraphs follow: what the code is for, "This code expires in 10 minutes.", "If you didn't request this, you can safely ignore this email.", then a "Certified" footer. Account-proof mail adds its own paragraph `Your confirmation token is <token>.`, which other tools read. The HTML follows ePDS with inline styles (white page, 600px maximum width) because many mail clients drop `<style>`; it has no dark-mode rules.
- **Subjects and wording.** Sign-in mail has the subject "Your Certified sign-in code"; for a first sign-in its body opens with "Welcome to Certified!" and says "Enter this code to confirm your email and create your Certified account." The returning sentence is "Use this code to sign in with Certified."; for a trusted client either sentence ends " and continue to <application name>". Other proofs are "Your Certified verification code" with "Use this code to <purpose>."
- **Sender.** A bare `MAIL_FROM` address is sent as `Certified <address>`; a display name you configured is kept. An application's name becomes the sender only when that application is a trusted client with its own HTML email template, as in ePDS. Only the trusted-client path supplies an application name; it is stripped of CR and LF and escaped in HTML. A client's own subject template still renders.
- **Threading.** Each delivery carries a fresh random `X-Entity-Ref-ID` that holds nothing about the recipient or the code, so a provider does not group a resent code with the earlier one. Mail queued by an earlier release is delivered as it was written.

### Terms of service and privacy policy links

Administrators set the deployment's terms of service and privacy policy on **Clients & Settings** or through `updateRuntimeSettings` under the keys `termsOfServiceUrl` and `privacyPolicyUrl`. They are runtime settings, never environment variables:

- **Valid values.** Each is an `https` URL without credentials, spaces or control characters, at most 2048 characters long. An invalid value is refused with `400 InvalidRequest`.
- **Both or nothing on the page.** The email form and the `authorize` screens (both account choosers and the consent page) read both on each request (`readLegalLinks`) and show their terms line or links only when both are valid. One link without the other is saved; the Admin page then says the line is hidden until both are set. A blank field removes that link.
- **Not recorded.** The line informs; Entryway does not record that a person saw or accepted the terms. The code form, the handle page and notices carry none.

### Hinted login and code budgets

When an authorization request includes a handle or DID `login_hint` for an active account with an email that this browser does not remember, Entryway skips the email-entry screen and sends an automatic code to the masked address. If the hint matches one fresh remembered session, the OAuth provider signs in silently when the app is already approved and otherwise that account's consent page shows. Unknown hints and `prompt=create` show the email form. `prompt=select_account` and a hint matching only a stale session show the account chooser (the email form when this browser remembers no matching account). Untrusted public clients store every prompt except `create` as `consent`, making `select_account` undetectable for those clients.

Automatic codes and user-entered email codes use two separate ten-minute rate-limit budgets that reset at fixed ten-minute boundaries:

- **Account budget (2 codes per 10 minutes).** Covers automatic codes and resends triggered by a handle or DID `login_hint`. Knowing a handle alone cannot exhaust the account's mailbox budget. Once the account budget is spent, Entryway shows the email form still bound to the account with a note naming the masked address.
- **Email budget (5 codes per 10 minutes).** Covers any send that explicitly names the email address—whether typed by the user, submitted as an email `login_hint`, or triggered by a remembered account's "Sign in with an email code" button (which requires a device session for that DID).

The following flowchart shows how hinted logins move between the two-per-account automatic budget and the five-per-email budget. Each budget step is labeled inline in the diagram text rather than relying on color alone.

```mermaid
flowchart TD
    A["Hinted login<br/>login_hint = handle or DID<br/>(first load or reload)"] --> E{"[Account budget: 2/10m]<br/>Fewer than 2 automatic codes<br/>sent to this account<br/>in this 10-minute window?"}

    E -- yes --> S1["[Account budget: 2/10m]<br/>Send code automatically"]
    S1 --> CP["Enter your code<br/>(masked address)"]
    E -- no --> EF["Email form, still bound to the account,<br/>with a note naming the masked address;<br/>nothing sent"]

    CP -- "Send a new code" --> E
    CP -- "Use a different email" --> SH
    EF -- "User types email" --> SH{"[Email budget: 5/10m]<br/>Fewer than 5 codes<br/>sent to this email<br/>in this 10-minute window?"}

    SH -- yes --> S2["[Email budget: 5/10m]<br/>Send code"]
    SH -- no --> L["Email form: too many codes<br/>for this email, with the time left"]
    S2 --> CP2["Enter your code"]
    CP --> V["Verify code"]
    CP2 --> V
    V --> CON["Consent page, when an<br/>approval is not reused"] --> OK["Signed in"]

    classDef auto fill:#fde68a,stroke:#b45309,color:#000
    classDef shared fill:#bfdbfe,stroke:#1d4ed8,color:#000
    class E,S1 auto
    class SH,S2 shared
```

### Email-hint sign-on

An email `login_hint` skips the email code when the address belongs to exactly one active account that this browser signed in to recently, matching handle-hint silent sign-on. If the client already holds approval for every requested scope and no `prompt` is set, the user returns directly to the client; otherwise Entryway shows the consent page. For an untrusted public client, the provider rejects `prompt=none` and stores every other prompt except `create` as `consent`, so a recent single-account match still shows the consent page without sending a code even when the client sent `prompt=login` or `prompt=select_account`. In every other case—shared emails (including inactive accounts), non-recent sign-ins, `prompt=login`, `prompt=select_account`, or lookup failure—Entryway sends a code.

Both the provider request's `login_hint` and any selected-account hint remain binding across authentication and flow restarts, and live account binding is rechecked before refreshing device membership. Security-revocation flows invalidate all Better Auth sessions for a DID's shared user. Ordinary verified email changes instead keep sessions on the previous user while atomically moving only the selected DID binding to the verified destination user without migrating sessions. OAuth and account data remain DID-scoped.

### Atmosphere handle hand-off

A client whose metadata declares `epds_handle_login_url` gets a "Sign in with Atmosphere" option on its Entryway sign-in page, for users whose account lives on another PDS. The page shows an "or" divider and a handle form that posts to `POST /auth/atmosphere-handoff`, so the option works without scripting. A small nonce-gated script, emitted by the email-login sign-in page itself, then hides the handle form behind a "Sign in with Atmosphere" button that switches between the two forms.

Entryway validates the URL when the authorization request is admitted (absolute `https:`, or `http:` for `localhost` and `127.0.0.1`; no credentials) and stores it on the sign-in flow, so the browser never supplies the target. The route requires the flow's CSRF token and browser, then answers `303` to that URL with `handle`, `iss` (the Entryway issuer) and the pushed request's `state` set through the URL's query, keeping the client's other query parameters. The client resolves the handle and starts a new authorization at the user's own PDS; Entryway does not resolve handles, and the original request stays pending until it expires. Standalone `/login` has no client and never offers the option.

Because Chromium applies `form-action` to the redirect that follows a form submission, the sign-in page that renders the option adds the hand-off URL's origin to its `form-action` directive, next to the client's `redirect_uri` origin. The page's render code decides this (`pageForFlow` options `scriptNonce` and `formOrigins`); it is never inferred from the page content.

### Client trust and signup consent skip

Because Entryway acts as the authorization server for every associated PDS, client trust uses a single Entryway-wide list and ignores each PDS's `PDS_OAUTH_TRUSTED_CLIENTS` setting. When neither `OAUTH_TRUSTED_CLIENTS` nor `trustedClientIds` in the service configuration file is set, only the primary client (`<clientUrl>/client-metadata.json`) is trusted. Setting `OAUTH_TRUSTED_CLIENTS` replaces both the config-file list and the default, so include every client that must remain trusted, including the primary client; setting an empty value trusts no client.

The following table describes the `OAUTH_TRUSTED_CLIENTS` environment variable. Invalid values stop startup with `InvalidOAuthClientPolicy` without echoing the rejected value.

| Setting | Values and behavior |
| --- | --- |
| `OAUTH_TRUSTED_CLIENTS` | Comma-separated `https` client metadata URLs; replaces the config-file list and primary-client default; `""` trusts no client |

The consent page always shows the full client ID as the application's address, in its parsed ASCII form with the host emphasized. It shows the client's self-declared `client_name` only when the client is trusted, because any client can claim any name. A loopback client is described as an application on the user's device. The trust answer is stored with the sign-in flow when the authorization starts.

Consent-skip rules differ between new signups and returning accounts:

- **New signups.** A newly created account skips consent only when the client is trusted and its metadata document contains `"epds_skip_consent_on_signup": true`. Matching ePDS behavior, `prompt=consent` does not override this opt-in. If checking the skip or reading client metadata fails, Entryway shows consent instead. A failure while issuing the authorization code occurs after the sign-in is claimed, requiring the user to restart from the client. A skipped consent still records the granted scopes.
- **Returning accounts.** Choosing a remembered account with a fresh session sends no code and skips consent only when the existing approval policy (`priorConsentSkip`) allows: the client already holds every requested scope, `prompt=consent` is absent, and an untrusted public client never qualifies. Entryway checks that policy directly without relying on provider prompt rewriting and repeats the check inside the authorization transaction so a concurrent revocation in Connected Apps still prompts for consent. A stale session shows the code form, and signing in with a code shows consent unless [email-hint sign-on](#email-hint-sign-on) applies. Email-hint sign-on applies the same stock provider policy (`checkConsentRequired`). See [Choosing an account](#choosing-an-account).

Confidential clients must also supply client authentication where required. The account console distinguishes ending a browser session, forgetting a device membership, and revoking application access, and states revocation effects explicitly, including outstanding access-token lifetime.

#### Authorization concurrency and fleet upgrades (maintainers)

Entryway coordinates authorization attempts and code exchange across concurrent requests and replicas using three `AsyncLocalStorage` contexts (`authorization`, `admission`, and `exchange`):

- **Remembered authorization (`runAuthorization`).** Runs inside the shared authority transaction (SQLite `BEGIN IMMEDIATE` or PostgreSQL transaction advisory lock), pairing device membership and grant reads with account and client approval generations so an older grant cannot bind to a newer version. Before publishing a code, the store rechecks the membership ID, approval generations, and requested grant scopes. Request deletion uses the same lock as update and consumption so a delayed update cannot recreate a deleted request.
- **Single active attempt per request (`admitAuthorization`).** Admission records the entry owner and device (clearing any unbound flow ID), and `flows.bindFlow` binds the flow ID once the flow is created. Replacing a flow retires the previous flow and rebinds the same request instead of starting a new attempt. Reopening the authorization URL resumes the bound flow (consent, account choice, or signup) without sending another code. If the bound flow no longer exists (for example, after account revocation), the same browser starts a new attempt. Choosing another mailbox redirects to the same entry and always requires fresh mailbox proof so a reload cannot act on a retired flow ID.
- **Code exchange (`runExchange`).** Carries the consumed code's DID, client, and approval generations across provider awaits. Token insertion verifies those generations atomically: revoking a grant invalidates any consumed or published code, even after fresh consent. Forgetting a device blocks a pending remembered authorization without invalidating an already-published code. Provider validation stays active, and a failed authorization inside the outer transaction rolls back the provider's request deletion.
- **Expired requests.** When the browser that started an expired request reopens it, Entryway deletes the row and returns an `access_denied` callback to the client. Any other browser is refused without a callback and the row stays in place, ensuring stored request parameters release only to the originating browser. A worker removes a request 24 hours after it expires (10 minutes after if no browser opened it) and a sign-in flow 24 hours after it started; reopening one after that shows an error page without returning to the app.
- **Limits on starting an authorization.** `POST /oauth/par` is limited per 5 minutes to 3000 for an authenticated client, 50 for a public client and address, and 3000 for one address (an IPv6 address counts by its /56) over all clients, including confidential ones: backends that share one outgoing address share those 3000. The address limit runs before the request body is read, so a refused request stores nothing per client, and the other counters are keyed by a digest. Each node counts in memory, so N nodes allow up to N times the limit and a restart resets it. A refused request answers `429 rate_limit_exceeded` with `Retry-After`. Token and revoke requests are not limited.
- **Rolling fleet upgrades.** Old authorization codes without an approval version fail closed, requiring clients to restart authorization. Legacy device memberships without an ID match as `null` while present, and un-upgraded nodes can reinsert rows lacking the membership identity guarantee. Upgrade all serving nodes together; during a mixed rollout, clients may receive `invalid_request` at code publication or `invalid_grant` at redemption and need to restart authorization. A release with such a change is a coordinated cutover and its release note says so; see [Upgrade several nodes](deployment.md#upgrade-several-nodes).

### Signup handle modes

A new account's handle follows one of three modes: `picker` (the user types it), `random` (Entryway assigns it), or `picker-with-random` (the user types it or presses "Generate random handle"). When an authorization starts, Entryway resolves the mode and stores it on the sign-in flow, where it survives mailbox switches and restarts. The first valid value wins: the `epds_handle_mode` query parameter on the `/oauth/authorize` URL, the `epds_handle_mode` field of the client metadata, the Admin setting `defaultHandleMode` (**Clients & Settings**, no environment variable), then `picker-with-random`. Unknown values are ignored, and a standalone sign-in uses the Admin default. A signup for a requested handle, or on a deployment with fixed public handles, is always a plain picker.

- **Picker modes.** The handle field checks availability while the user types through `GET /auth/check-handle`, which needs the browser's own signup flow with a verified email and is rate limited. It answers `{ "available": true }` or `{ "available": false, "reason": "invalid" | "unavailable" }`; a taken or claimed handle reads `unavailable` without saying whose. A malformed query is a `400`. Without scripting, the generate button posts to `/auth/generate-handle` and the form returns with a free random handle filled in.
- **`random` mode.** The user never chooses a handle, and the server enforces it. The first time the flow needs one, Entryway generates a free handle and stores it on the flow, so refreshes and error re-renders show the same handle, and account creation uses it whatever the form submitted. A handle taken before creation is replaced, a bounded number of times; one that creation refuses as invalid because its domain was removed is replaced and shown again before anything is created. `/auth/check-handle` and `/auth/generate-handle` are refused. After email verification, or when the authorization link is reopened, the account is created at once only when no invite code is required and a data server is eligible, using the ordinary account creation path and the same stored handle, so a failed automatic attempt, the form it falls back to, and a reopened link all use one handle. Otherwise the signup form shows the stored handle read-only, so the user supplies only the data server or invite code. If no free handle can be found, the form offers "Try again" instead of a field to type in.

### Account console and DID selection

Account settings carry the selected DID per request rather than storing persistent selection state:

- **Selection and validation.** A verified identity with one binding opens `/account` directly; multiple bindings display a chooser on `GET /account`. Submitting `POST /account/select` checks CSRF, rechecks the live binding, and redirects to `/account?did=<selected-DID>`. Entryway treats the query value as untrusted and revalidates it with `accountAccess.requireBoundAccount` on every request.
- **Action safety.** Every settings action carries the DID, and duplicate or conflicting selectors are rejected. Browser tabs remain independent, while a revoked session or unbound DID cannot reuse an old form or fall through to a sibling account. Settings and emailed proofs act only on the selected DID. Browser app-password creation rechecks the selected DID's binding inside the credential transaction so a concurrent mailbox change cannot attach the credential to a sibling account. No extra account schema or persistent selection state is stored.
- **Console views.** The console organizes views into Overview, Account (identity, recovery, lifecycle, and, only while a saved data-server move is unfinished, the button that continues it), Devices (browser sessions and remembered devices), Apps (application grants, sessions, and app passwords), and About, following the information architecture of the [stock PDS account UI](https://github.com/bluesky-social/atproto/tree/main/packages/oauth/oauth-provider-ui/src/routes/account/u/%24accountId). Navigation links and form actions preserve the selected DID. Completed sign-outs and session-invalidating changes return to sign-in.

### Confirm it's you

Sensitive account-console actions require a recent browser session—one that signed in or completed reconfirmation within ten minutes (`isRecent` in the shared security primitives). Every action is gated by default unless `noRecentLogin` explicitly exempts it.

The following table classifies account-console actions by their confirmation rule.

| Rule | Actions | Why |
| --- | --- | --- |
| Needs a recent session | `password-set`, `password-remove`, `app-password-create`, `backup-request`, `backup-confirm`, `backup-remove`, `status`, `migration-confirm` | These changes have no separate email proof: a backup email can recover the account, an app password is a long-lived credential, and `status` deactivates or reactivates the account. `migration-confirm` contacts the target PDS before checking its code, and continuing a saved migration checks no code. |
| Own primary-email code | `email-request`, `email-update`, `email-confirm`, `delete`, `delete-confirm`, `delete-later`, `delete-later-confirm` | Each flow requires a code sent to the primary email before applying changes, providing the same proof as reconfirmation. |
| Never asks | Viewing settings, `handle`, `revoke`, `grant-revoke`, `oauth-session-revoke`, `legacy-session-revoke`, `browser-session-revoke`, `browsers-revoke`, `device-revoke`, `app-password-revoke` | Revocations only reduce access, and an OAuth client with handle scope can already update the handle. |

Flows that send their own primary-email code skip the recent-session gate so the user enters one code rather than two, as shown in the following flowchart.

```mermaid
flowchart LR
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

Changing or removing a password does not ask for the current password because passwordless accounts have none and the recent session serves as proof. Account deletion still requires the password if the account has one.

The console enforces reconfirmation at action time through protected pages (`GET /account/manage/<page>` for `password`, `app-password`, `recovery`, and `status`, registered with `mountProtectedPage(name, { actions, render })`):

- **Page entry.** A recent session loads the form immediately; any other session sees the "Confirm it's you" prompt with a "Send code" button without automatically sending email.
- **Confirmation endpoints.** `POST /account/confirm/start` emails a one-use eight-digit `reconfirm` code to the primary email and accepts only a mounted page name or `settings` as the return target. `POST /account/confirm` verifies the code, records confirmation, and redirects to the protected page, or to the account page when the return target is `settings`.
- **Expired submissions.** Submitting a gated form after the ten-minute window applies no change and responds `403` with the "Send code" prompt targeting the owning page (`migration-confirm`, which no page declares, returns to account settings). Submitted form values are never stored or replayed.
- **Session and clock bounds.** Confirmations last ten minutes and belong strictly to their Better Auth session; signing out or revoking the session ends confirmation, and no other proof substitutes for it. Multi-node deployments require synchronized clocks because a timestamp recorded ahead of a checking node does not count and prompts again.
- **Code limits and errors.** Codes expire after ten minutes and allow five guesses; "Send a new code" replaces the active code, and a newer request from another tab supersedes it. A different session, user, or account receives `InvalidToken` without consuming guesses, and every send and resend shares the five-per-ten-minutes mailbox budget. Challenges carry only session, user, and return page, and direct callers of security primitives that request the recent-session check (`principal(actor, true)`) receive `403 ReauthenticationRequired`. No new schema, secret, or configuration setting is added.

### Account takedown

An operator can take an account down at Entryway; the PDS follows and an import keeps the state. Sign-in, OAuth, the account console and every account change refuse a taken-down account, except password reset by email and the three methods (`requestPlcOperationSignature`, `signPlcOperation`, `deactivateAccount`) a migration away needs from Entryway. Entryway applies the state first, with the revocation of every session, and a worker tells the PDS until it confirms. See [Account takedown](data-custody.md#account-takedown) for the state, the order and what a taken-down account can still do. The takedown of a single record or blob is the PDS's alone: Entryway authorizes, records and forwards it.

## PDS integration and fleet lifecycle

Maintain a protocol matrix for every applicable Entryway hook and XRPC method recording the serving host, credential type, request and response schemas, error behavior, and side effects across PDS callbacks, handle resolution, account lifecycle, identity operations, and scope references. Reference PDS source and tests define the contract; endpoint presence alone does not establish conformance. `tests/contracts/protocol-lexicons.test.mjs` checks a success answer from every `com.atproto` method Entryway serves against the lexicons of the pinned PDS, and the refusals its tests reach. A refusal name the lexicon does not declare is listed with its reason in `tests/support/protocol-differences.mjs`, or in the test file that alone reaches it. Extra fields on a declared output are allowed by the lexicon and are not reported.

Entryway answers these stock administrator methods from its own data, because the PDS behind an Entryway refuses them, has no handler for them or does not hold the data. The credential is HTTP Basic with `ADMIN_PASSWORD`, for every PDS, or with a [delegated admin key](pds-registry.md#delegated-admin-keys), for its own PDS. A key made for a `did:key` comes as a signed [UCAN container](pds-registry.md#keys-for-a-didkey-ucan) in a Bearer header instead. Both forms end in one caller, built from the stored key, so every rule below holds for both. The schemas are those of the stock lexicons with the additions named here, and every method answers `401 AuthRequired` without a valid credential and `403 Forbidden` to a key that does not cover it. When the keys of a PDS together ask [too often](pds-registry.md#delegated-admin-keys), each gets `429 RateLimitExceeded`.

| Method | Asks the PDS | Addition to the stock answer | Errors |
| --- | --- | --- | --- |
| `com.atproto.admin.getAccountInfo` | Yes | `emailConfirmed` | `400 NotFound`; `403 Forbidden` to a key for any account that is not on its PDS; `503 UpstreamUnavailable`, `502 AccountUnavailable` |
| `com.atproto.admin.getAccountInfos`, `searchAccounts` | Yes, once for each PDS of the page | `emailConfirmed` | `503 UpstreamUnavailable`, `502 AccountUnavailable` |
| `com.atproto.server.createInviteCodes` | No | None | `400 AccountNotFound`; `403 Forbidden` to a key for any account that is not on its PDS |
| `com.atproto.admin.getInviteCodes`, `disableInviteCodes` | No | `hostId` of a code | None of their own |
| `com.atproto.admin.disableAccountInvites`, `enableAccountInvites` | No | None | `404 AccountNotFound`; `403 Forbidden` as above |
| `com.atproto.admin.updateAccountHandle` | Yes, as in a user's change | None | `404 AccountNotFound`; `403 Forbidden` as above; those of a user's change; `409 AccountUnavailable`, `OperationPending`, `OperationRecoveryRequired` |

Entryway forwards these methods to the PDS of the account, with the PDS admin password that it stores. The credentials and the `401` and `403` answers are the same as above; `403 Forbidden` is also the answer to a key for any account that is not on its PDS. The query is built anew from the parameters that the lexicon declares, an error of the PDS keeps only a name that the lexicon declares, and no other text of the PDS reaches the caller but the reference of a takedown, up to 256 characters. No other method is forwarded for an administrator.

| Method | Answer | Errors |
| --- | --- | --- |
| `com.atproto.admin.updateSubjectStatus`, `getSubjectStatus` for a record (`com.atproto.repo.strongRef`) or a blob (`com.atproto.admin.defs#repoBlobRef`) | Stock; the update answers what the PDS confirmed | `400 InvalidRequest`, `NotFound`; `409 AccountUnavailable`, and `MigrationPending` for the takedown of a blob during a move; `503 UpstreamUnavailable`, `502 AccountUnavailable` |
| `com.atproto.sync.getRepo`, `getBlob`, `getBlocks`, `getLatestCommit`, `getRecord`, `listBlobs`, `getCheckout`, `getHead` | The bytes and the media type of the PDS, as they arrive | `400 InvalidRequest`, `RepoNotFound` and the names of the lexicon; `409 AccountUnavailable`; `429 RateLimitExceeded`; `503 UpstreamUnavailable`, `ServiceUnavailable`; `502 AccountUnavailable` |
| `com.atproto.space.getRepo`, `getBlob`, `getLatestCommit`, `getRecord`, `listBlobs`, `listRecords`, `listRepoOps` | As above | As above |

An answer that fails after it has begun closes the connection. See [Read repositories](pds-registry.md#read-repositories) for the limits and [Repository reads by an administrator](data-custody.md#repository-reads-by-an-administrator) for what keeps the content of a PDS from acting as a page of Entryway.

### Operator onboarding

The Entryway operator supplies public configuration values that the PDS operator must apply before Entryway associates that PDS. This adapts the [Rust operator onboarding process](reuse-assessment.md#operator-onboarding-reference) to unchanged reference PDS instances:

1. **Supply Entryway public configuration.** Provide `PDS_ENTRYWAY_URL`, `PDS_ENTRYWAY_DID`, `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX`, and `PDS_ENTRYWAY_PLC_ROTATION_KEY` (public values, not private signing keys). Additional recovery settings depend on the supported PDS profile; Rust-only peer-secret settings are not used.
2. **Apply configuration and restart the PDS.** The PDS operator applies those settings and restarts the PDS. Any host record staged beforehand remains disabled and unassociated.
3. **Verify live identity and outbound callback.** Verify the live PDS DID, protected-resource identifier, and issuer at both endpoints. For an unchanged stock PDS, the callback check is an authenticated outbound admin read from Entryway to the PDS using that host revision's credential (this does not observe a PDS-originated inbound callback).
4. **Associate and manage placement separately.** Only after verification succeeds may Entryway associate the PDS and separately enable placement. Failed or incomplete verification never activates association or admits new placements.

Protected registry staging, public trust export, outbound checks, and both `empty-stock` and `existing-stock` onboarding are implemented. A global administrator records either the PDS operator's `empty-stock` confirmation (`emptyStock: true`) or an `existing-stock` attestation (`onboardingMode: "existing-stock"`, `exportDigest`, `expectedAccountCount`, and optional `trustUnconfirmedEmails`), then associates the exact checked revision with placement disabled; inbound use remains unobserved (`inbound: "unproven"`), and attestation does not grant inbound authority. For `existing-stock` hosts, association sets `importState: "pending"`, which blocks authority activation (`409 AuthorityPhaseImportPending`) and placement until `scripts/import-pds-accounts.mjs` verifies accounts live against the PDS, commits DID/email/credential records atomically, and transitions `importState` to `"complete"` (see [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds) and [Migration and whole-PDS joining](data-custody.md#migration-and-whole-pds-joining)).

An associated host changes only through a successor revision: stage the successor, apply settings on the PDS, run the stock check, and promote. Changing `stagedIncomingMigration` relies on the operator's `modeDeclared` flag, and Entryway reruns the stock check without performing a test write.

Operators manage hosts in two ways:

- **Web admin interface (`/admin`).** A fleet administrator or a PDS operator signs in with an AT Protocol handle via OAuth 2.1. Fleet administrators are the DIDs in the `admins` table, seeded once from `ADMIN_SEED_DID`. A PDS operator is a member of an operator group that has at least one PDS, reads only those PDSes and their accounts, and can change only those accounts. Entryway resolves the role and the PDSes from the database on every request and never stores them in the session. Every page and method is closed to operators unless its route is opened to them. A change that an operator asks for reads the grants and the account's PDS again in the transaction that makes the change, so a grant that was just revoked, or an account that just moved, stops it. What Entryway has already saved is then finished, also when the operator loses the PDS meanwhile. The same transaction refuses a new email address, a new password and a deletion for an account that has a role in the console: the first two can let the operator sign in as the account and so with its role, and the last takes its access away. An account on a PDS of this Entryway signs in to the console through Entryway only, which is checked in the transaction that stores the session. See [Roles](pds-registry.md#roles) and [Who can sign in to the console](pds-registry.md#who-can-sign-in-to-the-console).
- **Admin XRPC API (`/xrpc/org.hypercerts.entryway.admin.*`).** Automation and bootstrap scripts can call the same operations with `ADMIN_PASSWORD` HTTP Basic authentication. Lexicon schemas for these methods are in [`lexicons/`](../lexicons/README.md).

For full procedures and limits, see [Change an associated host](pds-registry.md#change-an-associated-host).

### Registry lifecycle

Operators control each associated host's lifecycle transitions. Putting a host into `Draining` via `lifecycle drain` stops new placements while leaving existing accounts in place; running an active drain (`drain-start`, `drain-cancel`, `drain-status`) moves accounts to a chosen destination. Retiring a host requires zero placements, zero unfinished operations, no active drain run, and no unreleased retained obligations; `release-retention` clears only the retained obligations (retained source copies, unused reserved keys, and deleted-account rows) and prevents re-enabling the host afterward. For runbooks, see [Drain and retire a host](pds-registry.md#drain-and-retire-a-host).

The following diagram illustrates the operator-controlled lifecycle states of a registered PDS host.

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryTextColor":"#172B4D","lineColor":"#45556C","edgeLabelBackground":"#FFFFFF","fontFamily":"Arial"},"flowchart":{"nodeSpacing":40,"rankSpacing":55,"curve":"linear"}}}%%
flowchart LR
  configured["PDS configured<br/>Supplied settings applied and restarted"]
  registered["Associated after verification<br/>Not yet eligible for placement"]
  enabled["Enabled<br/>Accept new placements"]
  draining["Draining<br/>No new placements; optional drain-start moves accounts"]
  retired["Retired<br/>Retain required history"]
  configured -->|"Verify outbound identity and attest configuration"| registered
  registered -->|"Operator enables healthy host"| enabled
  enabled -->|"Operator runs lifecycle drain"| draining
  draining -->|"Zero placements, open operations, or active drain; retention released"| retired
  draining -->|"Operator re-enables (no active drain, before retention release)"| enabled
  classDef blue fill:#DBEAFE,stroke:#315582,color:#172B4D,stroke-width:2px;
  classDef mint fill:#DCFCE7,stroke:#32694D,color:#172B4D,stroke-width:2px;
  classDef peach fill:#FFEDD5,stroke:#8A5A2B,color:#172B4D,stroke-width:2px;
  classDef violet fill:#EDE9FE,stroke:#65538A,color:#172B4D,stroke-width:2px;
  class configured,registered blue;
  class enabled mint;
  class draining peach;
  class retired violet;
```

Lifecycle, health, and placement follow four operational rules:

- **Health separation.** Health is observed independently from lifecycle state; an unhealthy enabled PDS receives no new placements.
- **Planned drain versus disaster recovery.** Planned draining requires a readable source host; disaster recovery requires a separate restore procedure.
- **Successor revisions and host removal.** Any associated host outside `Retired` accepts a successor revision, and promotion preserves its lifecycle state and association. Hosts leave service only through retirement; there is no static host configuration file to edit.
- **Deterministic placement and `pdsId` override.** Default placement chooses deterministically by configured order, then host ID, among enabled, healthy, trusted hosts. The signup form and account settings offer no server choice: signup takes the default placement, and settings cannot start a move. An [invite code bound to a host](pds-registry.md#invite-codes) chooses that host ahead of default placement, for a sign-up that names no `pdsId` and is not already saved with another host; it does not make the host eligible. An administrator can [move one account](pds-registry.md#move-one-account-to-another-host) from its page in the admin console. XRPC `createAccount` and the `migration` methods still accept a `pdsId` for any eligible host from any caller, ahead of restricting it to trusted clients; an ineligible requested host is refused with `PdsLifecycleIneligible` and never redirected. Restarts, upgrades, and mode changes do not require draining, though a mode change is refused while unfinished work exists on the host (see [Change an associated host](pds-registry.md#change-an-associated-host)).

## Current baseline and delivery gaps

Implemented foundations include the [Drizzle database boundary](database.md), [shared operation ownership and verified recovery](shared-operations.md), [bounded deployment lifecycle and profile controllers](deployment-profiles.md), provider wiring, Better Auth OTP integration, atomic account and DID invariants, indexed device lookup, branding, durable mail delivery, and PDS registry operations—including `existing-stock` PDS onboarding and chunked verified account import, host-reference decoding, retirement-blocker reporting, active host drain orchestration, and retention release (with undecoded product tables such as incoming arrivals and external imports still failing closed).

Remaining delivery gaps include:

- Existing ePDS deployment conversion (TECH-697) and automatic public-departure settlement for imported accounts.
- Full ePDS production consent and freshness parity, complete XRPC adapters, and production email delivery across the XRPC surface.
- Off-site disaster recovery qualification and independent third-party public-protocol migration tool qualification (for backup, isolated restore, signing-key rotation, and rollback procedures, see [Backup, restore, signing keys, and rollback](backup-and-recovery.md)).

For the complete defect and limit inventory—including moderation interoperability and the JWT credential-lifetime defect—see [Known limits](implementation-assessment.md#known-limits). For cutover ordering and custody rules, see [Data model, identity custody, and migration](data-custody.md). Architectural diagrams describe design structure and do not assert live build or test results.

## Resilience and shared state

Request balancing must preserve one canonical issuer and consistent signing configuration across replicas:

- **Database availability.** Multi-node deployments require PostgreSQL for shared account, authentication, and operation state; configuration rejects SQLite in multi-node mode because SQLite is not a multi-node failover store. Single-node deployments accept SQLite or PostgreSQL (see [Database configuration and contracts](database.md)). Every deployment profile documents database availability, readiness, draining, worker ownership, and recovery behavior explicitly.
- **Durable work and uncertain outcomes.** Workers claim operations durably before issuing external side effects, using versioned updates and bounded leases to stop stale instances from completing duplicate transitions. A lost SMTP acknowledgement can still mean email was delivered, so Entryway does not promise exactly-once mail. PDS and PLC outcomes must be observed before retrying ambiguous mutations. For an unacknowledged mutable PDS request, recovery requires operator evidence that the old dispatcher cannot resume and that old upstream work has completed or drained; a status read or expired lease alone never clears a durable pending admission (see [Supported operator recovery](shared-operations.md#supported-operator-recovery)).
- **Shared-authority outages.** A complete outage of Entryway or its authority database disrupts login, token refresh, signup, and delegated account operations across all associated PDS instances. PDS-local operations with already-issued valid tokens continue only while the PDS can satisfy authentication, scope, account-state, and expiry checks without calling Entryway (see [Shared-authority outages](deployment-profiles.md#shared-authority-outages)).
- **Repository locality.** Balancing Entryway HTTP requests does not relocate repositories or replicate PDS data. PDS placement, drain, transfer, and disaster recovery retain their own authority and data-integrity requirements.

## Settled design boundaries

The operator onboarding order and isolated per-organization deployment model are settled architectural contracts. There is no inter-Entryway discovery-router requirement, and none of these contracts authorize forking the reference PDS. Remaining engineering work centers on existing ePDS deployment conversion, operational custody and recovery qualification, public-protocol migration qualification, and the open limits tracked in [Implementation assessment](implementation-assessment.md).

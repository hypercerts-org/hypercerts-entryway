# hypercerts-entryway

## 0.2.0

### Minor Changes

- 0d7bcb3: Browser account access now resolves only through an established DID-to-Better-Auth
  user binding for a persisted, verified identity. Matching email addresses no
  longer select or acquire an account. Verified browser and XRPC registrations save
  the owner user ID in the existing durable registration intent and commit its
  binding atomically with account activation; retries cannot claim an active,
  unbound account. Startup performs no email-based binding or backfill.

  No schema migration is included. Existing active accounts without an established
  binding require an explicit trusted repair before browser access; this change adds
  no repair command. Multiple-account selection remains unsupported and fails closed.
  See [identity custody](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#1-account-identity-and-ownership).

- 2460635: After email OTP verification, users with multiple established DID bindings can choose which account to use before continuing OAuth authorization. The chooser rechecks the selected binding and preserves the original authorization request. Until access is granted or cancelled, users can return to the chooser from the consent page and pick a different account.
- 376aefc: Account settings now asks a user to confirm it's them by email code instead of sending them back to sign in.

  - Setting or removing a password, creating an app password, managing recovery emails and deactivating or reactivating the account are now buttons on the settings page. Each opens its own page; when the session signed in more than ten minutes ago, that page first shows "Confirm it's you" and emails an eight-digit code to the primary email on request.
  - Entering the code returns to the page the user opened and covers further changes in that browser session for ten minutes.
  - A protected change submitted after the ten minutes have passed, including completing a data server migration, is not made; the user confirms and makes the change again.
  - The code expires after ten minutes, allows five guesses, works only in the browser session that requested it and counts against the existing limit of five emailed codes per mailbox every ten minutes.
  - Email change, account deletion and requesting a data server migration no longer need a recent sign-in, because each flow already requires a code sent to the primary email.
  - Revoking an app password no longer needs a recent sign-in, matching the other revocations.
  - Changing the handle no longer needs a recent sign-in, because an OAuth app with the handle permission can already change it.
  - Changing or removing a password no longer asks for the current password; the recent session is the proof.
  - Direct callers of the password and recovery-email operations still receive `403 ReauthenticationRequired` when the session is not recent.
  - No operator action, configuration or migration is required; see [Confirm it's you](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#confirm-its-you).

- 31b5477: Account settings now require an explicit account choice for verified email identities linked to multiple DIDs. The chosen DID is carried through each settings action and revalidated, so stale or revoked selections cannot retarget another linked account. No database migration or operator configuration change is required.
- 55219bb: Revoking an app grant now prevents earlier OAuth approvals and codes from issuing tokens, even during an exchange. Existing access tokens can remain valid until expiry. Forgetting a device returns 404 if the selected account is absent.

  This release needs a coordinated cutover: nodes of the old and the new release must not serve together, because mixed nodes enforce grant revocation inconsistently. See https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes. Upgrade all serving nodes for consistent enforcement. Clients with unredeemed pre-upgrade codes must restart authorization.

- 1d8c2d7: Replace the PDS registry CLI (`scripts/pds-registry.mjs`) with an XRPC-backed web admin interface at `/admin` authenticated via AT Protocol handle OAuth login.
  Set `ADMIN_SEED_DID` (`adminSeedDid`) to seed the initial administrator DID once on startup; browser login works in both `bootstrap` and `registry-serving` phases.
  Existing databases at the current schema upgrade automatically on startup via native Drizzle migrations with no data loss.

  - Added `/admin` fleet overview, per-PDS structured management pages, authority/keyring controls, and administrator roster management.
  - Added `/xrpc/org.hypercerts.entryway.admin.*` endpoints (`ADMIN_PASSWORD` remains accepted only as a headless/bootstrap XRPC fallback).
  - Added native Drizzle Kit migrations (`src/database/migrations/`) executed by Drizzle `migrate()` on startup for SQLite and PostgreSQL.
  - Removed `scripts/pds-registry.mjs` from the repository and container image.

- 2dbd6e5: The admin interface now shows when a PDS host needs reauthorization after its verifier policy changes, for example after a change to `PDS_REGISTRY_TARGETS` or a release that changes how the policy is computed. Previously the host only showed stale health, and the policy controls were hidden in a collapsed section.

  - The fleet overview at `/admin` shows a banner listing each affected host and its next step, and marks the host **Verifier policy changed** or **Reauthorization required**.
  - The host's page opens with a **Verifier policy changed** card that walks through advancing the policy, running an outbound check and reauthorizing the active revision. A pending successor revision must be resolved first; a retired host needs no steps. While the policy still differs, the health card states that health samples are refused.
  - `listPdsHosts` and `getPdsHost` return `policyAction` (`resolve-successor`, `advance`, `check`, `reauthorize` or `null`), and `getPdsPolicy` returns `authorized`: for an associated host, whether its serving revision is authorized under the stored policy generation; `null` for an unassociated host.

  See [Reauthorize after a verifier policy change](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#reauthorize-after-a-verifier-policy-change).

- 74a2533: The administrator XRPC API (`/xrpc/org.hypercerts.entryway.admin.*`) is now described by Lexicon schemas in `lexicons/org/hypercerts/entryway/admin/`: every query and procedure with its parameters, input, output and named errors, plus the shared object definitions in `defs.json`. Scripts can use them to validate requests and responses. See [`lexicons/README.md`](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/lexicons/README.md).

  Correction: a duplicate or missing administrator or trusted client, removal of the last administrator, and a missing or invalid CSRF token on an administrator XRPC call now answer with their own error names (`AdminAlreadyExists`, `AdminNotFound`, `LastAdminCannotBeRemoved`, `TrustedClientAlreadyExists`, `TrustedClientNotFound`, `InvalidCsrf`). The deployed application previously reported each of them as `RequestFailed`; the HTTP status codes are unchanged.

  Incompatible change for scripts and the sample client: five JSON endpoints moved to XRPC methods with Lexicon schemas, and the old paths no longer exist. Update callers:

  | Old path                      | New method                                                        |
  | ----------------------------- | ----------------------------------------------------------------- |
  | `POST /signup/request-code`   | `POST /xrpc/org.hypercerts.entryway.signup.requestCode`           |
  | `POST /migration/request`     | `POST /xrpc/org.hypercerts.entryway.migration.requestMigration`   |
  | `POST /migration/status`      | `POST /xrpc/org.hypercerts.entryway.migration.getStatus`          |
  | `POST /admin/reconcile`       | `POST /xrpc/org.hypercerts.entryway.admin.reconcile`              |
  | `POST /admin/scope-reference` | `POST /xrpc/org.hypercerts.entryway.admin.registerScopeReference` |

  `getStatus` now answers `404 NotFound` instead of a `null` body when the account has no managed migration. `reconcile` now answers `{"results": [...]}` for a full pass and `{"observation": {...}}` when given a `did`, instead of a bare array or object. Authentication and request bodies are unchanged.

- 616fdb7: OAuth clients can now offer "Sign in with Atmosphere" on the Entryway sign-in page by declaring `epds_handle_login_url` in their client metadata. The URL must be an absolute `https:` URL (plain `http:` only for `localhost` and `127.0.0.1`) without credentials; any other value is ignored and the page shows only email sign-in. Entryway sends the browser to that URL with `handle` (what the user typed), `iss` (this Entryway's issuer) and the pushed request's `state` added to the query, keeping the client's other query parameters, so the client can resolve the handle and start a new authorization at the user's own PDS. The hand-off is not offered to standalone `/login` sign-in. No Admin setting or environment variable is involved.
- 6afb996: Entryway now delivers signup codes and account security tokens through the configured mail relay. It supports authenticated SMTP over TLS and a configurable sender. `com.atproto.admin.sendEmail` returns `sent: true` only after the relay accepts the message. [SMTP settings](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md#smtp-delivery-configuration)
- 2914bce: Bound how long a PostgreSQL authority transaction can wait for, and hold, the
  authority lock. Three new PostgreSQL-only settings are refused with SQLite and
  fail startup with `InvalidDatabaseConfiguration` when out of range:

  - `DATABASE_LOCK_WAIT_MS` (default `15000`, `100`–`120000`): an authority
    transaction that has not acquired the lock in this time fails with
    `AuthorityBusy`, HTTP 503 with `Retry-After: 1`. Background workers retry on
    their next pass, and an operation's lease renewal retries at its next
    heartbeat.
  - `DATABASE_TRANSACTION_IDLE_MS` (default `30000`, `1000`–`600000`): PostgreSQL
    ends a transaction that holds the lock but sends nothing for this long, for
    example on a frozen or dead node, so the other nodes continue. Its caller
    fails with `DatabaseTransactionAborted`.
  - `DATABASE_STATEMENT_TIMEOUT_MS` (default `30000`, `1000`–`600000`): limits each
    statement inside an authority transaction or read snapshot, row-lock waits
    included; it fails with `DatabaseStatementTimeout`. It does not limit the
    wait for the lock itself.

  Each node now queues its own authority transactions in memory and sends one
  at a time to the lock, so reads keep free pooled connections while writes
  wait. Host drain status reads use a read-only snapshot and no longer take the
  lock. Nodes of this and the previous release can serve together, so the
  release can be rolled one node at a time. Until every node runs this release,
  a stalled transaction on a previous-release node is not ended by
  `DATABASE_TRANSACTION_IDLE_MS`, and upgraded nodes fail with `AuthorityBusy`
  while it holds the lock. See
  [Authority-lock limits](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#authority-lock-limits).

- 5299350: Publish container images once per commit. A push to the `staging` branch, a `vX.Y.Z` release tag or a manual run of the `Candidate images` workflow now builds `ghcr.io/hypercerts-org/hypercerts-entryway/entryway` and `ghcr.io/hypercerts-org/hypercerts-entryway/ingress` (`linux/amd64`), or reuses the images already built for that commit. A tag adds `:v<version>`; every image also carries `:sha-<commit>`, and the ingress image `:tree-<hash>`. Deploy by digest, which the workflow records in its run summary and in the `candidate` artifact together with the schema triple. The images hold no secrets, each carries a build provenance attestation, and the Entryway image reports its source commit as `fingerprint.application.revision`. Publishing an image does not deploy it. The `staging` branch only points at `main` commits and moves by fast-forward; see [Releasing](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/RELEASING.md#candidate-images).
- fb38b04: Add trusted-client OTP email template support (`email_template_uri`, `email_subject_template`, `client_name` From display name) with light/dark mode default templates and Admin UI management for allowed email template domains (`emailTemplateAllowedDomains`).
- 9ff8e13: `GET /_ready` now reports what the answering process loaded at start in a new `fingerprint` object, in both phases: `digest`, `application` (`version`, and `revision`, the 40-character source commit baked into the image as `ENTRYWAY_REVISION` or else `RAILWAY_GIT_COMMIT_SHA`), `schema` (`backend`, `identity`, `migrations`, `head`), `authority` (`bootstrap` or `registry-serving`, the application this process mounted), `keyring` (`activeKeyId`, the sorted `keyIds` it loaded, and `keyChecks` with one check value per key), `verifier` (`digest`, `targetsDigest`, `caDigest`, `origins`), `signing` (`issuer`, `serviceDid`, `jwtPublicKeyHex`, `plcRotationKeyDid`, `plcRecoveryKeyDid`), `secrets` (`dpop`, `session`), `clients.trustedDigest` and `healthContacts.digest`.

  Nodes that report the same `fingerprint.digest` loaded the same values for these inputs. The digest does not cover other settings, such as `ADMIN_PASSWORD`, the private signing keys, SMTP, `SERVICE_HANDLE_DOMAINS`, `PLC_DIRECTORY_URL` or the tuning variables.

  The object holds identifiers, SHA-256 digests and check values only: no key material, address list, CA content, client URL or e-mail address. `secrets.dpop` and `secrets.session` are 12-character check values of `OAUTH_DPOP_SECRET` and `BETTER_AUTH_SECRET`, so that nodes with different secrets are visible: the first 12 hex characters of an HMAC-SHA-256 keyed by the secret over a fixed label. They are not the secrets and not a value Entryway uses for anything else. A check value is published only for a secret of 64 hexadecimal characters with at least 10 distinct characters, as `scripts/generate-secrets.mjs` produces; for any other secret the field is `null`, nothing derived from the secret is published, and the fingerprint cannot show whether nodes agree on it. No startup rule changes: a deployment with a secret in another format starts as before.

  `keyring.keyChecks` holds, for each loaded registry key, the first 12 hex characters of an HMAC-SHA-256 keyed by that key over a fixed label that includes the key ID. Two nodes that hold the same key ID with different key bytes report different values; equal `keyIds` alone do not show that. `healthContacts.digest` is a plain SHA-256 of the contact list: it shows a difference between nodes, and someone who can read it could confirm a guessed list, so it stays behind `ADMIN_PASSWORD` like the rest. `clients.trustedDigest` covers the trusted-client list as resolved, including the default built from `OAUTH_CLIENT_URL`.

  `/_ready` also reports `authorityPhase`, the shared phase and generation read from the database. A node whose `fingerprint.authority` differs from `authorityPhase.phase` started before activation and needs a restart.

  The `entryway.started` log line carries the same `fingerprint` object. `/_readyz` and `/_health` are unchanged, and `/_ready` still requires `ADMIN_PASSWORD`.

- 3e4074c: Add a root `Dockerfile` for the Entryway image. It runs as uid 1000, listens on `PORT` (default `3000`) and takes every setting from variables; `node scripts/generate-secrets.mjs` is included and prints a consistent set of secrets. With PostgreSQL, `/data` is not needed. Allow a stop grace period of 20 seconds or more so a stop finishes cleanly.

  Four settings are documents or PEM text that are awkward as variables: the registry keyring, the PDS registry targets, the registry CA bundle and the health contacts. Set each either as content or as a file, never both:

  | Content variable       | File variable               |
  | ---------------------- | --------------------------- |
  | `PDS_REGISTRY_KEYRING` | `PDS_REGISTRY_KEYRING_FILE` |
  | `PDS_REGISTRY_TARGETS` | `PDS_REGISTRY_TARGETS_FILE` |
  | `PDS_REGISTRY_CA`      | `PDS_REGISTRY_CA_FILE`      |
  | `PDS_HEALTH_CONTACTS`  | `PDS_HEALTH_CONTACTS_FILE`  |

  The image entrypoint writes a content variable to a `0600` file under `/run/entryway`, sets the file variable and unsets the content variable. If both are set, the container prints `<CONTENT> and <FILE> are both set` and exits 1. Outside the image, the file variables keep their meaning: `PDS_REGISTRY_KEYRING_FILE`, `PDS_REGISTRY_TARGETS_FILE`, `PDS_REGISTRY_CA_FILE` and `PDS_HEALTH_CONTACTS_FILE`.

- 4523155: Add `ingress/Caddyfile` and `ingress/Dockerfile`, a Caddy reverse proxy for deployments whose platform terminates TLS at its edge, such as Railway. It adds CORS headers to `/xrpc/*` and `/.well-known/atproto-did` and forwards the client address as a single `X-Forwarded-For` entry, so per-IP request budgets keep seeing the client. It takes that address from a proxy on a private network (`trusted_proxies static private_ranges`) and believes every peer in those ranges. A client-sent `X-Forwarded-For` entry is therefore ignored only when the platform's edge appends the address it received rather than passing the client's header through, and only for requests that arrive through that edge. Another service on the private network can send any address, so keep the ingress the only public service and run it beside services you control. Check the edge with the forged-header probe in [Verify a new deployment](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#verify-a-new-deployment), step 8. If the platform's proxy is not on a private network, every client is seen as the proxy's address until that proxy's range is trusted. The ingress adds no CORS headers to `/oauth/*`, where the OAuth provider sends its own, to the account pages or to the admin routes.

  Build it from the repository root with `docker build -f ingress/Dockerfile .` (on Railway, `RAILWAY_DOCKERFILE_PATH=ingress/Dockerfile`). It listens on plain HTTP on `PORT` (default `8080`), takes the upstream from `ENTRYWAY_UPSTREAM` as `host:port`, and has no admin endpoint. When the platform's proxy is not on a private network, set `TRUSTED_PROXIES` to its address range. The variable replaces the default private ranges, so list every proxy that sits in front, including the private ranges if a private hop is one of them. Put it in front of Entryway as the only public service; use `/_readyz` as its healthcheck path, which it proxies to Entryway. See [Browser access to XRPC](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md#browser-access-to-xrpc).

- ec14dc2: - Configure public-only `plcRecoveryKeyDid`, distinct from the hot key. New accounts order optional user recovery, operator offline recovery, then Entryway hot authority; pending registrations keep their selected keys. Public references do not prove private-key custody or recovery readiness.
  - PLC confirmation mail is durable; consuming confirmation and authorizing signing are atomic. A lost public signing response requires fresh confirmation. Managed handle changes and moves save signed operations before sending and reuse them after interruption. Directory refresh preserves custody history without granting access or clearing uncertain writes; signing alone does not prove publication.
  - Acknowledged registrations can activate during classified transient directory outages, keeping `custody:refresh-pending` until observation succeeds. Invalid evidence, custody conflicts and lost ownership still block activation.
  - Registration and hosted-handle changes share configured-domain, single-label and 3–18-character limits.
  - **Requires a fresh database; no existing-database upgrade.** Full public migration and disaster recovery remain unqualified; repository signing keys remain PDS-owned.
- 273e4bc: Add shared database authority, durable account-operation recovery and bounded
  deployment lifecycle support for unchanged Bluesky reference PDS instances.

  Choose `DATABASE_BACKEND=sqlite` (default) or `postgresql` with
  `DEPLOYMENT_MODE=single-node` (default). PostgreSQL requires `DATABASE_URL`; SQLite
  rejects it and stores `account-authority.sqlite` under `STATE_DIRECTORY` (default
  `/data`). Multiple Entryway instances require `DEPLOYMENT_MODE=multi-node` with
  PostgreSQL, the same canonical issuer and consistent signing configuration. Account
  claims, browser identity and revocation commit together. Request balancing does
  not replicate or relocate PDS repositories.

  Start with fresh authority state. These schemas provide no automatic upgrade or
  compatibility aliases for earlier internal databases. Public account migration and
  existing ePDS deployment conversion remain separate requirements; fresh initialization
  does not replace them. See [database configuration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md).

  Route ingress using `/_readyz`; `/_health` reports process liveness and authenticated
  `/_ready` retains operator detail. Unready or draining instances refuse new requests
  with HTTP 503 and `Retry-After: 2` before work starts. `DATABASE_PROBE_TIMEOUT_MS`
  defaults to `2000` (range 1–10000), and `SHUTDOWN_TIMEOUT_MS` defaults to `15000`
  (range 1–60000). Run `node dist/src/main.mjs` under a signal-forwarding supervisor.
  SIGTERM/SIGINT stop new admission and scheduling, then drain requests/workers;
  successful drain exits 0, deadline expiry exits 1 and retains durable state.
  See [deployment configuration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md).

  Account execution leases remain 120 seconds with 30-second renewal; mail claims
  remain 30 seconds. A lost or ambiguous PDS response keeps the exact operation and
  target pending and blocks conflicting account changes. Retry or lease expiry alone
  cannot clear it. Use the existing administrator-authorized recovery endpoints only
  after isolating the old dispatcher and establishing upstream completion/drain; a
  fresh operation-specific observation then determines safe continuation. Attestations
  are trusted operator assertions. SMTP uncertainty can produce duplicate delivery.
  See [recovery procedure](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md#supported-operator-recovery).

  These local deployment capabilities do not establish independent-tool migration,
  fleet management or complete production recovery. Moderation coordination and the
  known credential-lifetime boundary defect remain unresolved; see
  [implementation limits](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/implementation-assessment.md#known-limits).

- eee6eaf: Add `DATABASE_POOL_MAX` to set the number of pooled PostgreSQL connections per
  Entryway process. It defaults to `10` and accepts an integer from `2` to `100`.
  It applies to PostgreSQL only: startup fails with `InvalidDatabaseConfiguration`
  when it is out of range or set with SQLite. Budget connections as
  `max_connections ≥ peak nodes × (DATABASE_POOL_MAX + 2) + superuser-reserved + operator sessions`.
  See [connection budget](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#connection-budget).
- ac6fdd1: A host drain no longer selects an account whose public departure has been settled. `drain-start` and its top-up make no item for a row with status `departed`, and such an account's item closes as a deleted or moved account's does. A drain never moves a `departed` account.

  A departed account and any `account_departures` receipt naming its source host count as one retained copy of that host under `retention.retainedSources` in `retirement-status` and `show`, with its DID in `samples.retainedSources` and never under `placements`. Retiring that host answers `PdsRetirementBlocked` until the operator releases its retention.

  Limits: nothing sets an account to `departed` yet, so no operator action is needed. Non-qualifying (held) departures are not yet persisted as held: they leave the account row in its existing status (such as `active`) and are not yet excluded from host drains.

- 53dce31: Entryway now persists departure holds in `account_departure_holds` when departure verification sees a real departure signal that fails local settlement qualification. Held cases include partial moves, moved or returned accounts, incoming arrivals, and unbuilt settlement lanes.

  - **Credentials preserved:** Held accounts keep their current status and Entryway credentials untouched until an operator reconciles them. Holds never auto-resolve or auto-expire, and ordinary accounts or transient PLC/PDS errors never record a hold.
  - **Host drain exclusion:** Host drains skip accounts with an active departure hold for their current `(did, hosting_generation)` and refuse drain admission. Entryway cancels pre-existing unstarted drain items without mutating the account row.
  - **Retirement visibility and blocking:** `getPdsRetirement` and host retirement blockers now report `departureHolds` and `samples.departureHolds`. The reference proof decodes departure holds as `placement` references on their source host, so retention release cannot bypass an active hold.
  - **Database migration:** Additive Drizzle Kit migrations add the `account_departure_holds` table on SQLite and PostgreSQL. Entryway applies these migrations automatically on startup.

  See [Data model and custody: What is implemented](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) and [PDS registry operations: Inspect retirement blockers and reference reconciliation](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#inspect-retirement-blockers-and-reference-reconciliation) for operational details.

- 4375661: Associating or retiring a host is no longer refused, as unmapped, because Entryway signed an operation for an account's holder: a completed or refused `signPlcOperation` no longer leaves custody evidence that the reference check cannot read.

  A public departure that Entryway settled is also decoded by the reference proof: its receipt and the account's `departed` row name the source host as a retention reference, so they do not block associating or retiring unrelated hosts while continuing to refuse the source host when retention references are checked. Nothing settles a departure yet, so no operator action is needed.

- 624c28b: For operators of Entryway-signed moves (incoming arrivals, external imports and
  managed moves): right after `reserveSigningKey`, Entryway now calls the
  destination's `com.atproto.server.reserveKemKey` with the same service
  authorization and names the returned key as `#atproto_kem` in the move it signs.

  - A destination that answers HTTP 501, 404, the XRPC `MethodNotImplemented`
    code, or the 0.5.x catch-all's HTTP 400 `InvalidRequest` with message exactly
    `No service configured for com.atproto.server.reserveKemKey` has no such
    method, so the move names no KEM key. A 0.5.x destination with an app view
    configured answers 401, so moves to it fail closed. Any other failure
    (5xx, network, authorization, or a 200 reply whose key is null, missing or
    not a `did:key`) stops the move before anything is signed or published
    instead of omitting a key. An incoming arrival reports `AccountUnavailable`
    (502) and an external import `OperationRecoveryRequired` (409). A managed
    move returns the destination's own HTTP status and error code
    (`SchemaConflict`, 503, for an invalid key), and later attempts report
    `OperationRecoveryRequired` (409) until operator recovery.
  - The previous host's `#atproto_kem` key is never carried over.
  - Fresh SQLite and PostgreSQL schemas add a nullable `arrival_reservations.kem_key`
    column, stored in the same record as the reserved signing key. There is no
    upgrade migration; databases are recreated.

- 3a92865: Support onboarding existing populated Bluesky reference PDS instances in place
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

- a237ffa: For operators running the synthetic external-migration workflow on a registry authority, reserve the exact destination host revision and recheck eligibility before the first destination signing-key request. Imported accounts retain that revision for routing and recovery; missing or changed placement tuples are refused. The signed destination move publishes that revision's PLC endpoint, the bare origin for a stock host, so the stock destination accepts the account. Uncertain requests still require verified operator recovery, without choosing a replacement host.

  This changes the fresh database schemas; recreate disposable databases rather than restoring incompatible state. It does not qualify public-provider interoperability or change individual incoming-migration policy.

- 4331715: A node that receives `SIGTERM` or `SIGINT` now keeps serving for a short time before it closes, so that a stop behind the ingress fails no request. At the signal, `/_readyz` answers 503 `draining` and every response carries `Connection: close`; the node still admits and serves requests for `SHUTDOWN_WITHDRAWAL_MS`, then closes its listener and drains as before. Previously the listener and idle connections closed at once, and a request other than `GET` that the ingress wrote to a closing connection could be answered 502.

  New setting `SHUTDOWN_WITHDRAWAL_MS`: default `5000`, integer `0`–`30000`. Keep it at or above the ingress's `ENTRYWAY_HEALTH_INTERVAL` plus `ENTRYWAY_HEALTH_TIMEOUT` (2 s and 3 s by default). `0` restores the immediate close.

  Operator action:

  - Every stop takes about 5 seconds longer. `SHUTDOWN_TIMEOUT_MS` still counts from the signal and now includes this wait: with the defaults, admitted work has 10 seconds to finish instead of 15. Raise `SHUTDOWN_TIMEOUT_MS`, and your platform's stop timeout with it, if you need the full 15 seconds.
  - Startup now fails with `InvalidLifecycleConfiguration` when `SHUTDOWN_WITHDRAWAL_MS` is not below `SHUTDOWN_TIMEOUT_MS`. A deployment that sets `SHUTDOWN_TIMEOUT_MS` to `5000` or less must also set `SHUTDOWN_WITHDRAWAL_MS`.
  - `GET /_ready` still answers `status: "ready"` during the wait; `/_readyz` reports `draining`.

- 6fe2b1d: Add configurable signup handle modes. Clients choose a mode with `epds_handle_mode` (`picker`, `random` or `picker-with-random`) in their client metadata or on the `/oauth/authorize` URL; otherwise the Admin setting `defaultHandleMode` applies, which defaults to `picker-with-random` and is changed under **Clients & Settings** (no environment variable). The signup form checks handle availability while typing and offers a "Generate random handle" button; `random` mode assigns the handle on the server (the user never chooses it) and creates the account at once when no invite code or data server choice is needed.
- c0c0cf9: For operators initializing fresh state, the database schema now includes durable
  storage for dormant incoming arrivals: an immutable
  `{operation, incoming DID, selected PDS and endpoint}` tuple with the saved
  verified user and email, a hashed 24-hour arrival authorization, conditional
  persistence of the reserved public repository key, and one claimed arrival per DID
  with completed history retained.

  Claim and reservation behavior:

  - Preparing an arrival records an unclaimed preparation that reserves nothing:
    not the DID, the handle or the email. Any number of users may hold unclaimed
    preparations for the same DID, at most one per user. A new preparation by the
    same user deletes that user's earlier unclaimed one in the same transaction, and
    a preparation that is refused leaves the earlier one in place.
  - An arrival becomes claimed when a source-signed handoff is admitted. Only a
    claimed arrival reserves its DID, handle and email against competing account
    and migration writes, and only a claimed arrival is projected as migration
    pending. A second claim for a claimed DID is `OperationPending`, and a DID,
    handle or email taken since preparation is refused at the claim with the
    matching stable code (`IdentityConflict`, `HandleNotAvailable`,
    `EmailNotAvailable`). A race between claims resolves to the same codes instead
    of a database error.
  - An unclaimed preparation lapses with its 24-hour code and is deleted when it
    is found expired. Cancelling an unclaimed preparation deletes it without an
    operation owner; a repeated cancel finds nothing and returns `AccountNotFound`.
    Cancelling a claimed arrival always returns `OperationRecoveryRequired`: its
    remote obligations may exist and it stays pending for verified recovery. A
    claimed arrival does not expire with its code, and local deletion never claims
    that remote private material was removed.
  - A destination email used by an individual arrival must be unique. It is no
    longer shared with another identity's claim, reservation or claimed arrival.
    Whole-server association imports keep their existing shared-claim behaviour,
    so the two paths stay explicitly distinct.
  - An arrival authorization is stored only as a hash and must expire no later than
    24 hours after issue. The ceiling is enforced when the code is written and again
    by a database constraint.

  Reservation and journal behavior:

  - Writes to a claimed arrival require its own claim. A worker holding the
    `arrival:<did>` admission under a different operation, or a sibling unclaimed
    preparation for the same DID, is refused with `OperationConflict` and nothing
    is written.
  - A saved public key is immutable for its arrival and is included when a valid
    arrival code resolves the saved arrival. A different key for the unchanged
    tuple is recorded in the same transaction as an uncertain reservation
    (`saved-key-differs`) with an attempt row. Binding, the destination move, code
    renewal and further reservation results then return
    `OperationRecoveryRequired`. Nothing silently reallocates or switches placement.
  - A signed public PLC operation is journaled before it is dispatched. The
    source-authorized handoff and the Entryway-signed destination move are stored
    with their exact bytes, CID and kind, in the same fenced transaction that
    advances the arrival, so a destination move cannot be recorded ahead of its
    handoff. Recorded bytes are immutable: repeating the same operation and CID is
    idempotent, while a different operation or CID for the same kind is a conflict.
    Private key material never enters this table, and no new status value is added.
  - Preparation requires the actual signed source predecessor, its CID, source
    public facts and approved ordered custody. A handoff must keep every rotation
    key the source already has, in order, and may add at most one key; a list that
    drops or reorders a key is rejected so recovery authority is not discarded.
  - Accepted admissions are immutable per method and bind the saved principal,
    DID, request digest, code generation and verified credential issuer and ID.
    Exact retries under current ownership do not advance the version. Bearer
    credentials and arrival codes are not stored in arrival admissions.
  - Migration-pending access is derived from the current claimed operation, not a
    new account status. An arrival does not gain ordinary access or activation
    from storage alone, and no readiness or completeness claim is made here.

  Operators must initialize fresh state for the changed database schema. This is
  not a database-upgrade procedure or a qualification of public account migration.
  No public route, remote write, credential signing or activation is added by this
  change. Readiness and public exposure remain separately gated.

- 5aa1bf4: Operators can now see and approve an incoming account arrival's pending recovery
  over HTTP. `POST /_operations/status` accepts the `arrival:<did>` resource in
  addition to `did:` and `email:`, and `POST /_operations/recovery` approves the
  attempt IDs that status reports. Both use the same
  Entryway administrator credential and the same trusted isolation and drain
  attestations. This includes an activation the destination acknowledged but
  Entryway did not observe: approve `observe` first, which lets the saved user's
  retry complete only if the backend is active, or `retry-if-safe`, which also lets
  it resend only if the backend is observed paused. Without approval the arrival
  keeps returning `OperationRecoveryRequired`. See
  [shared operations](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md#supported-operator-recovery).
- d8f627f: For maintainers assembling the still-dormant incoming flow, this adds the code that turns a prepared arrival into a
  provisioned, still-pending destination. It accepts the source-signed authority
  handoff, which claims the DID, then reserves the destination repository key and
  creates the destination account ahead of data transfer. Nothing here is reachable yet: no route is
  mounted, so an operator sees no behaviour change until the public API is
  assembled.

  Dormant preparation now checks the destination browser session, origin/CSRF and
  fresh OTP before saving an unclaimed preparation that holds nothing. It validates the configured
  PLC history and retains the exact signed predecessor and CID, including legacy
  `create` identities. Existing rotation priority is preserved; the Entryway hot key
  is added only within the protocol limit. This remains preparation evidence, not
  source ownership or activation readiness.

  Dormant authenticated admission now verifies the source repository JWT's document
  identity, controller, method, audience and replay identity, with a maximum
  300-second lifetime. Handoff admission and signed public bytes commit together
  before directory dispatch. The claim, replay binding, signed handoff and pending
  checkpoint commit together after the source credential verifies. Lost responses retain the existing isolation/drain
  recovery requirement; saved-owner continuation reuses accepted bytes without a
  new source credential after key cutover. Creation admission reuses registration's
  real invitation producer atomically, without copying raw invite codes into incoming
  journals. Supported creation fields are handle and optional DID, email and invite;
  other stock optional fields are explicitly rejected. Dormant creation continuation
  now uses the saved owner and admission without a new source JWT or arrival code.
  It journals the exact destination move, observes and pauses the backend using
  the destination revision's administrator credentials, and atomically binds the pending account
  with invitation completion. Lost creation or pause responses still require
  verified isolation/drain recovery. A published move without a backend stays
  pending without blind creation or fresh key reservation. Public migration
  qualification remains separate work.

  Dormant saved-user lifecycle: renewal issues a replacement code after a fresh
  destination OTP, and cancellation deletes an unclaimed preparation without
  touching the DID. A claimed arrival is never cancelled and keeps its recorded
  admissions across renewal. Renewal stays available between provisioning and
  binding, where replaying the already accepted `createAccount` with the new code
  needs no source credential and resumes the saved provisioning.
  Admission requires the current, unexpired code and refuses a stale one with
  `ArrivalExpired`.

  What this will mean once it is wired:

  - The destination PDS is asked for a public repository key without any Entryway
    credential. Only the public key is stored; the private key stays on that PDS.
    Early cutover, separate deactivation and retained recovery obligations are what
    this flow claims — it is **not** an independent interoperability claim.
  - The repository key is reserved only after the handoff is canonical and the DID
    is claimed. A lost reservation response keeps the arrival pending for operator
    recovery rather than silently reserving elsewhere.
  - The source-signed handoff is checked against the expected predecessor, the
    approved key order and the unchanged source service, verification key and
    aliases. A full key list is rejected rather than truncated, and removing or
    reordering keys is refused. The accepted operation is stored before it is sent
    directly to the configured PLC directory, and publication is only claimed once
    canonical history shows it.
  - Destination creation requires a fresh source credential scoped to account
    creation; a handoff-scoped credential cannot authorize it. Account creation
    publishes Entryway's destination move, so the account is briefly active before
    it is deactivated. The two steps stay distinct, and the result is a pending
    arrival rather than a usable account. A creation or pause that certainly did not
    take effect can be resent after operator approval.
  - Every unresolved step — an unobserved handoff, a creation whose response was
    lost, a deactivation that did not take effect — keeps the arrival pending with
    a stable recovery code. None of these are repaired by signing a different
    identity operation.

  Until the remaining readiness work lands, no transfer credentials are issued and
  no arrival becomes active.

- a0aea85: Entryway now accepts an existing account from an external PDS. Earlier incoming
  changes shipped dormant; this release mounts the whole flow, so the lifecycle,
  tracked-credential and activation behavior they describe is now reachable.
  It does not certify that an account's data transferred completely, and it adds
  one nullable schema column (the recovery key) and no configuration key. The routes are mounted on every
  deployment (single-node SQLite, multi-node, and deployments with no migration
  intent) with no configuration key or opt-out. Multi-node PostgreSQL deployments
  are not qualified for incoming migration.

  What operators and users now see:

  - **Browser surfaces.** `GET /incoming` and `POST /incoming/prepare`, `/renew`,
    `/cancel`, `/recover`, `/activate`, `/resume` and `/code`. Each needs the
    verified browser session, the same-origin CSRF token and, except `/resume`,
    `/code` and the read-only page, a fresh destination email code. The body is
    strict JSON (or a form), the same-origin check runs before any budget is spent, and an unknown field is `InvalidRequest`. Another user's
    operation and an unknown one are the same `AccountNotFound` 404. Responses are
    `Cache-Control: no-store`. The arrival code is shown once and only its hash is
    stored.
  - **Tool surfaces (standard XRPC).** `com.atproto.identity.submitPlcOperation`
    and `com.atproto.server.createAccount` are incoming only when the
    `Entryway-Arrival-Code` header is present, and then are never handled as
    hosted-account or managed movement. They also need a source service JWT bound
    to that method, to Entryway's DID and to the arrival's DID. Without the header
    those routes behave as before. `createAccount` returns the standard tracked
    access and refresh credentials only after the account is bound; its supported
    body is `handle` plus optional `did`, `email`, `inviteCode`, `password` and
    `recoveryKey`. A `password` (12 to 256 characters) becomes the account password
    and works for sign-in once the account is active; without it the account keeps
    email-code login. A `recoveryKey` must be a public secp256k1 or P-256 `did:key`
    (`InvalidRequest` otherwise) and is placed first in the rotation keys of the
    destination move, ahead of the approved list; activation accepts exactly that
    list. A replay must repeat both exactly. `verificationCode`, `verificationPhone`
    and `plcOp` are rejected with `InvalidRequest`. `refreshSession` and
    `activateAccount` serve a tracked arrival credential and otherwise fall through
    unchanged, after one family lookup on every such request. Once a migration is
    finished, a later ordinary deactivation and reactivation use the ordinary route.
  - **Arrival code selects the arrival.** The tool surfaces carry no cookie, so
    the presented current arrival code selects the arrival and the user saved on
    it. The source service JWT is still required; the code alone admits nothing.
  - **Lost operation ID.** Preparing again replaces the saved user's own unclaimed
    preparation. A repeat `/incoming/prepare` by the same saved user for a DID
    their own claimed arrival holds keeps its `OperationPending` refusal and adds
    that user's own `operationId` and `version`. Never an arrival code, and never
    for another user's arrival.
  - **Extra surfaces.** `/incoming/resume`, `/incoming/activate`, `/incoming/code`
    and the `GET /incoming` status page are extra browser surfaces beyond the
    accepted contract.
  - **Lifecycle.** An arrival code lasts 24 hours and is renewable with a fresh
    email code. Cancelling deletes an unclaimed preparation; once a handoff is
    admitted, cancel returns `OperationRecoveryRequired`. An exact replay of an
    admitted tool request is not re-verified, so it works after the identity moved
    to the destination and resumes the saved steps; a different body is
    `OperationConflict`. The saved user recovers lost credentials with
    `/incoming/recover` (new credentials, fresh email code) or continues with
    `/incoming/resume`. A directory outage or head change after the handoff claim
    is `OperationRecoveryRequired`, not `IdentityConflict`.
  - **Pending accounts.** Until activation a migrated account is paused. OAuth
    authorization, account settings, signup, status, handle, deletion and PLC
    operations refuse it (`MigrationPending` or an honest page), and ordinary status
    changes cannot activate it. Browser email sign-in is designed to succeed and
    then show the pending page; a known defect makes it answer 404 "Account not
    found" today, with no session. An unclaimed preparation never blocks anyone.
    Activation is one operation for the saved user (fresh email code,
    `/incoming/activate`) and for an authorized client (its tracked access
    credential on `activateAccount`, including the stock PDS callback). The client
    decides when to activate; Entryway checks identity, binding and backend state,
    not repository or blob completeness, and does not stop later source writes.
  - **Limits you should know.** From the identity move until activation the
    account is unavailable to the network, for as long as the client takes to
    import and activate; the source keeps its copy. If a user stops after the
    authority handoff and no destination account is created, the Entryway rotation
    key stays on their DID: Entryway does not remove it, and the user removes it
    through their source PDS. A known defect: a handoff signed before the source's
    PLC head moved (for example after a handle change there) is refused with
    `OperationRecoveryRequired` but still claims the arrival, so its DID, handle and
    email stay held at Entryway; neither cancel nor the operator recovery releases
    it. Rotating or replacing credentials does not revoke
    an access token already issued: the stock PDS accepts it until it expires
    (five minutes). Request budgets reuse existing producers: browser preparation spends the
    ordinary signup per-IP budget and incoming `createAccount` the ordinary
    `createAccount` per-IP budget (30 per ten minutes each, so retries after
    `OperationRecoveryRequired` spend it); `submitPlcOperation` and the other
    browser forms have no per-IP budget; and five fresh-code requests per ten
    minutes per purpose and user. New stable error codes in
    failure logs: `ArrivalExpired`, `ArrivalProofRequired`, `OperationConflict`,
    `OperationLeaseLost`, `OperationNoLongerPending`, `OperationRecoveryRequired`.

  See the [incoming migration guide](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/incoming-migration.md)
  for the accepted contract and its known defects. Release qualification is not
  complete: no unmodified existing migration tool has been shown to complete the
  journey.

- e03fd8e: Add `CLIENT_IP_HEADERS` to `ingress/Caddyfile` (default `X-Forwarded-For`, space-separated) so deployments behind a platform edge that overwrites a dedicated client-IP header can select it without trusting undocumented public proxy ranges. On Railway, where traffic arrives through an inner `100.64.0.0/10` hop (outside Caddy's `private_ranges`) behind rotating edge PoP addresses and Railway sets `X-Real-IP`, operators can set `TRUSTED_PROXIES=100.64.0.0/10` and `CLIENT_IP_HEADERS=X-Real-IP` and verify forged-header rejection with [Verify a new deployment](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#verify-a-new-deployment), step 8. Existing deployments that leave `CLIENT_IP_HEADERS` unset keep `X-Forwarded-For` unchanged.
- 3de17db: When the ingress built from `ingress/Dockerfile` has no ready node, a browser
  (a request whose `Accept` header contains `text/html`) now gets a branded page
  that says the service is unavailable and links to https://certified.instatus.com.
  The page is shown whenever the ingress itself refuses a request: HTTP 503 with
  `Retry-After: 2` when no node is ready, including the window after
  `Activate authority` until a node restarts, and Caddy's 502 or 504 after a failed
  upstream round trip. It keeps the status, `Cache-Control: no-store` and the CORS
  headers on `/xrpc/*` and `/.well-known/atproto-did`, and is sent with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` (the application's page
  policy without a script source), `Referrer-Policy: same-origin` and
  `X-Content-Type-Options: nosniff`. API clients still get the JSON body. See
  [deployment](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md).
- 3ad3c75: With `DEPLOYMENT_MODE=multi-node`, a running node now checks every `PDS_HEALTH_INTERVAL_MS` that its registry keyring holds every key that stored PDS credentials reference, the rule that startup already enforces. A node that lacks one stops being ready: `/_readyz` answers 503 `unavailable`, new requests are refused with 503 and `Retry-After: 2`, its background workers stop, and it logs `registry.keyring.unavailable` with `missingCount` and `referencedKeyIds` (key IDs only). The node stays out of service until it is restarted with a keyring that holds every referenced key. Previously such a node kept reporting ready and failed the affected requests with HTTP 500 `RequestFailed`.

  An administrator command that needs the missing key before the node has withdrawn now fails with HTTP 503 and the code `PdsRegistryKeyUnavailable`, on both the XRPC and the `/admin/pds-registry` routes.

  Operator action:

  - During a keyring rotation, restart every node with the new keyring before you stage hosts or run `rewrapKeyring`; a node that is behind withdraws itself instead of failing requests.
  - Never remove, or roll back to the old keyring, the last node that holds a key listed in `referencedKeyIds`. If no running node holds a referenced key, every node withdraws within one `PDS_HEALTH_INTERVAL_MS` and the ingress answers 503 for all requests. This happens when the only nodes with a newly active key are removed after they wrote under it, or when a stray process with another keyring writes to the shared database. Roll forward instead.
  - In that state `/_ready` and the administrator commands are refused as well. Read `referencedKeyIds` from the `registry.keyring.unavailable` log line and compare it with `fingerprint.keyring.keyIds` in the node's `entryway.started` line.
  - The only recovery is to put the key with that ID and those exact bytes back into the keyring of the nodes and restart them. Startup refuses a keyring without it. If the key bytes are lost, restore the database from a backup taken before the row was written.
  - The check compares key IDs. Two nodes with the same key ID and different key bytes are not withdrawn; compare `fingerprint.keyring.keyChecks` to find them.

  Single-node deployments are unchanged. See [Rotate the registry keyring](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#rotate-the-registry-keyring).

- 7a2a991: Managed PDS migration now holds placement when source deactivation is not observed or the activated target's repository does not verify under its signing key. A qualifying return to a retained host stages and verifies the repository and imports blobs through the standard flow, publishes the exact signed PLC operation, then activates and re-signs before committing placement. Uncertain publication requires observation-based recovery; a conflicting PLC head requires operator reconciliation. Return placement also requires a matching canonical PLC audit observation, which is committed with custody history and claim release. Audit conflicts or unavailable evidence leave the move pending for reconciliation. Operators must not activate both hosts or overwrite repositories.
- 5243656: Entryway now verifies and settles cooperative public departures for hosted accounts that have a completed `plc-sign` release event. During account reconciliation and through the mounted departure observer, Entryway reads the account's PLC audit log before and after a pinned, read-only `com.atproto.admin.getAccountInfo` probe against the source PDS; when the surviving PLC chain has moved off managed hosts with retired managed keys and the source PDS reports a valid `deactivatedAt` timestamp within an unchanged PLC head bracket, Entryway atomically transitions the account to `departed`, records the immutable `account_departures` receipt, and revokes local credentials and sessions.

  Only active or deactivated accounts with a completed Entryway-authorized `plc-sign` release are nominated for reconciliation; accounts without a `plc-sign` release are not scanned. Transient PLC or PDS unavailability leaves the candidate pending without mutating account authority.

  Unresolved limits: non-qualifying departures are not yet persisted as held and therefore remain in their existing status without host-drain exclusion; user-recovery-key and user-signed departures without an Entryway `plc-sign` release are not yet verified or settled.

- fa722ed: Account authority now permits multiple DIDs to share a primary email and lets one verified Better Auth user bind multiple DIDs through explicit account verification. Authorized external migration may use a destination email different from the source email, without binding an unbound same-email sibling. Email changes affect only the selected DID; an administrative change leaves it unbound until verification and does not rewrite a shared Better Auth user. Revocation still invalidates every browser session for a shared user, while OAuth and account data remain DID-scoped.

  The fresh SQLite and PostgreSQL schemas change; no automatic upgrade for existing databases is provided. This does not add the account chooser or whole-PDS association import.

- d948395: Let the ingress image (`ingress/Dockerfile`) front several Entryway nodes. `ENTRYWAY_UPSTREAM` now takes one or more `host:port` values separated by spaces. The ingress probes `/_readyz` on every upstream and sends traffic only to ready ones. A request goes to another upstream when its connection failed or, for `GET`, after a failed round trip. New variables:

  - `ENTRYWAY_LB_POLICY`: default `least_conn`; `round_robin` is also accepted, for deterministic tests. Any other value stops the ingress at startup with `ENTRYWAY_LB_POLICY must be least_conn or round_robin`.
  - `ENTRYWAY_HEALTH_INTERVAL`: default `2s`, a Caddy duration.
  - `ENTRYWAY_HEALTH_TIMEOUT`: default `3s`, a Caddy duration; keep it above `DATABASE_PROBE_TIMEOUT_MS`.

  Existing deployments with a single `ENTRYWAY_UPSTREAM` need no change.

  Behaviour change: the ingress withdraws an upstream as soon as its `/_readyz` fails. When no upstream is ready, it answers HTTP 503 itself, with `Retry-After: 2`, `Cache-Control: no-store`, a JSON body that points to https://certified.instatus.com, and the usual CORS headers on `/xrpc/*` and `/.well-known/atproto-did`. While no upstream is ready, the ingress holds each request for up to 5 seconds before it answers the 503, and serves the request instead if a node becomes ready in that time. Caddy's 502 and 504 keep their status, gain the same body and `Cache-Control: no-store`, and carry no `Retry-After`. After `Activate authority`, every node that started in bootstrap stops being ready, so the ingress refuses requests until at least one node has been restarted: treat activation and restart as one maintenance step. See [Deploy on Railway](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#deploy-on-railway).

- 572edaa: Entryway now runs on Node.js 26 LTS. The container image is built on `node:26-bookworm-slim` (Debian 12, unchanged), and installing from source requires Node.js 26 or later (`engines.node` is `>=26.15.1`); install with Node.js 26 before upgrading a source deployment. Stored data and configuration are unchanged, so nodes can be upgraded one at a time.
- cd6f025: OAuth apps calling account endpoints that Entryway serves now get the same refusals as from a stock PDS (`@atproto/pds` 0.5.36).

  - `requestEmailUpdate` and `updateEmail` return `403 Forbidden` with "Use the account manager interface to update email address associated with an account".
  - Account deletion requests and app-password endpoints return `403 Forbidden` with "OAuth credentials are not supported for this endpoint".
  - `activateAccount` returns `403 Forbidden` with "Account reactivation is not available with OAuth credentials. Sign in to your account management page to reactivate."
  - `deactivateAccount` succeeds when the app was granted `account:status?action=manage`; otherwise it returns `403 ScopeMissingError`.
  - A call missing a granted permission, such as changing the handle without `identity:handle`, returns `403 ScopeMissingError` naming the missing scope.
  - These replace the earlier `403 InsufficientScope` response for OAuth credentials; legacy app-password tokens still receive `InsufficientScope`.

- 7f5c90e: New accounts now skip the consent screen when signing up through a trusted app whose metadata sets `epds_skip_consent_on_signup: true`. If checking this fails, consent is shown as usual.

  Set trusted apps with `OAUTH_TRUSTED_CLIENTS`, a comma-separated list of client metadata URLs (must be `https`). This replaces `trustedClientIds` in the config file and the built-in default, so list every client you want trusted. Leave it empty to trust none. A non-`https` URL stops Entryway from starting. See [client trust and signup consent skip](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#client-trust-and-signup-consent-skip).

- 9fbb923: Replaying an OAuth authorization code still fails with `invalid_grant` and revokes the session issued for that code, but no longer signs the browser out. A remembered device that is still fresh can authorize again without a new email code. This follows the stock `@atproto/oauth-provider` 0.29 behavior. See [Login and application authorization](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#login-and-application-authorization).

  The consent screen now groups and describes `space:` permissions instead of listing them as unrecognized.

  Nodes can be upgraded one at a time: stored authorization requests, tokens, device sessions and authorized clients keep the same format, and no database migration runs. Until every node is upgraded, the node that handles a request decides two things: whether a replayed authorization code also signs the browser out, and whether `space:` permissions are kept (new nodes) or dropped (previous release).

- a642ec0: OAuth apps can start an email-first sign-in by adding `login_hint=<email>` to the `/oauth/authorize` redirect URL. Entryway sends the sign-in code straight away and shows the code entry page, unless this browser can sign the single account in without one ([see email hint sign-on](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#5-login-and-application-authorization)).

  - Put the email only on the redirect URL. A pushed authorization request still accepts only a handle or DID as `login_hint`.
  - A handle or DID `login_hint` from the pushed request takes precedence, and the email on the URL is ignored.
  - The email does not restrict the account. After the code, users whose email is linked to several accounts still choose one.
  - An invalid email or more than one `login_hint` shows the usual sign-in page instead. With `prompt=none` the email is ignored and the request follows the stock provider, which may redirect straight back to the app. The normal code request limits apply.

- 0117ea1: - A handle or DID `login_hint` for an account this browser doesn't remember now goes straight to the code step, emailing the code and showing the masked address (ePDS format, e.g. `***a.***t@***a.***m`). Unknown hints, accounts without email, `prompt=create`, and `prompt=select_account` from trusted or confidential apps still show the sign-in page. These automatic codes, and re-sends of them, are limited to two per account per ten minutes and don't use the email's code budget; after that the page shows the email form with a note naming the masked address, and typing the email sends a code.
  - An email `login_hint` matching one active account remembered in this browser within seven days no longer sends a code. If the app is confidential or trusted, already holds every requested scope and there is no `prompt`, it signs in directly; otherwise the consent screen is shown. `prompt=login` still sends a code.
  - A code sign-in always shows the consent screen, as a stock PDS does. See [client trust and consent skips](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#client-trust-and-signup-consent-skip).
- 357e6a4: - Require email OTP if a remembered OAuth device is more than seven days old. Choosing that remembered account sends the code to its email straight away. The page shows the address masked (for example `***a.***t@***a.***m` for `karma.secret@zoepa.com`) and never includes it in the HTML.
  - Make sure the selected account stays the same throughout authentication and flow restarts, so outdated or mismatched state cannot give another account access.
  - The separate ten-minute account-console security check remains unchanged.
- f2f1d69: Add optional `OPERATION_LEASE_MS` to set the shared-operation lease. The default stays 120000 ms (120 seconds). Accepted values are integers from 5000 to 600000; anything else stops startup with `InvalidOperationLeaseConfiguration`. Renewal runs every 30 seconds or every quarter of the lease, whichever is shorter. A shorter lease lets another process recover a crashed owner's operation sooner, at the cost of more frequent renewal writes. See [shared operations](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md).
- 77493c8: An open email-code page in an OAuth sign-in now checks every 60 seconds, while
  its tab is visible, that the client's pushed authorization request is still
  alive, and each check renews the request's five-minute inactivity window. When
  the request or the 15-minute sign-in has expired, the page hides "Send a new
  code" and offers "Start over", which returns the user to the `redirect_uri` from
  the client's pushed authorization request with `error=access_denied`,
  `error_description=Sign-in session expired`, `iss` and `state`, instead of
  stranding them on an Entryway error page. Code verification, resending,
  changing the email, account creation and the other authorization-flow pages
  leave the same way when their request has expired, including when the provider
  itself reports the expiry. The provider's other refusals (already authorized,
  another client, another device) are unchanged and still return the provider's
  own `access_denied` description.

  Two routes are new. `GET /auth/ping?flow=<id>` answers `{"ok":true}` or
  `{"ok":false,"reason":"par_expired" | "flow_expired" | "no_par" | "transient"}`
  with `Cache-Control: no-store`. It never renews or rotates the device session
  and never sets a cookie, and it does not extend a code's expiry, the 15-minute
  sign-in limit or a sign-in session. Its only side effects are renewing the
  pushed request and the provider's own cleanup of a broken device cookie pair or
  a dead request. A failure it cannot classify answers `transient` with status 503
  and logs `par.ping-failed` with a stable error code. `POST /auth/abort` (the
  "Start over" form, with the flow's CSRF token) ends the flow, removes the pushed
  request and leaves for the client; if the request cannot be removed it answers
  500 and logs `par.retire-failed` instead of telling the client the sign-in
  ended. The code page's content security policy now includes
  `connect-src 'self'` for the heartbeat. No Admin setting, environment variable
  or schema migration is involved, and nodes of the previous release can serve
  alongside this one.

- 781e8b7: A global administrator can start a host drain with `node scripts/pds-registry.mjs drain-start --host <hostId> --request-file <path>` (`POST /admin/pds-registry/hosts/:hostId/drain`). The request file holds exactly `revision` (the host's active revision), `expectedLifecycleVersion`, `targetHostId` (the one host its accounts move to, which must be able to take accounts now) and `commandKey` (a retry key). The command sets the host `draining`, which stops new placements on it, and creates a drain run with one item per account on the host. Sending the same request again returns the same run. `PdsDrainConflict` (HTTP 409) answers a `commandKey` reused with a different request, a destination that is the host itself, and a second run while one is active; that last case only when the request names the host's current revision and lifecycle version, because the first start moves the lifecycle version on. A stale revision or lifecycle version, a destination that cannot take accounts, or an unknown host is refused with `OperationConflict` (HTTP 409). `lifecycle drain` is unchanged: it stops new placements and starts no run.

  After `drain-start`, Entryway moves the host's active accounts to the named destination one at a time, with no user action and no further command. An account that is not active, such as a deactivated one, is not moved and shows `DrainAccountIneligible`. A move starts only while the source host is healthy and the destination can take accounts; until both are true the remaining accounts wait and nothing is sent to either PDS.

  `node scripts/pds-registry.mjs drain-status --host <hostId>` (`GET /admin/pds-registry/hosts/:hostId/drain`) shows the host's current run, which is its active run or else the latest one: its state, destination and version; how many accounts are waiting to be started (`pending`), started and not finished (`admitted`), moved (`complete`), `cancelled` and `abandoned`; `finishing`, how many started moves a cancel left to finish; up to 50 accounts that carry an error, with their DID and code; and for an active run `gate`: `sourceReadable` and `destinationEligible`, whether moves can start right now. `finishing` is 0 unless the run is cancelled, then it is the number of its `admitted` items. Every run answer carries it, so `drain-start` and `drain-cancel` answer with it too. A host with no run answers `drain: null`.

  A global administrator can cancel an active drain with `node scripts/pds-registry.mjs drain-cancel --host <hostId> --request-file <path>` (`POST /admin/pds-registry/hosts/:hostId/drain/cancel`). The request file holds exactly `drainId` (the run's id, as `drain-start` and `drain-status` print it) and `expectedVersion` (the run's version as `drain-status` shows it). The run ends as `cancelled`. A request names one run: sending the same request again answers that run, also after a later `drain-start` on the host, and it cannot end another run. A run of another host, an unknown run, a version that is not the run's and a run that is not active are refused with `PdsDrainConflict` (HTTP 409). Cancelling is forward-only: accounts whose move has not started stay where they are and are never moved by that run, and a move that has already started finishes. Nothing moves back. The host stays `draining`, so it takes no new accounts. `lifecycle enable` is refused with `PdsDrainConflict` while a run is active; after a cancel it brings placement back, also while moves are still finishing. To drain the host again, start a new run.

  After `drain-cancel`, a move that had been admitted but had reserved nothing, signed nothing and written nothing is given up: its account stays on the host exactly as it was, nothing is sent to either PDS, and its item shows `abandoned`. This includes a move the destination refused after admission: its account can then be moved by a new `drain-start`, once the destination can take accounts again. Every other move that had started still finishes.

  `show` gains `retirement`, what stands in the way of retiring the host (counts and sample DIDs), and `drain`, the same status as `drain-status`.

  The schema gained two tables for drain runs and their items. Disposable databases are recreated.

  The `retire` lifecycle command (`POST /admin/pds-registry/hosts/:hostId/lifecycle`) now answers `PdsRetirementBlocked` (HTTP 409) while anything of these remains on the host, and `show.retirement` lists each of them with counts, and with sample DIDs (up to 20) for accounts, moves out and retained copies:

  - an account on the host, active, deactivated or still being created (`placements`);
  - unfinished work: a signup, import or arrival that is reserved or claimed and not finished, a move into the host that is not finished, a move out of it that is neither complete nor refused, a standalone signing-key reservation that has not finished, a request to the host whose outcome is unknown, and an active drain run (`operations`);
  - something the host must keep: the inactive copy of an account that moved away (`retention.retainedSources`), a reserved key that no account uses, including the unused key of a finished move into the host (`retention.reservedKeys`), and the row of a deleted account (`deletedAccounts`).

  A cancelled drain run does not block by itself; a move it left to finish does. A record that only says the host was once called, such as a completed status change, does not block retirement, and it still blocks associating a host with that identity or address. `retire` still answers `PdsEnrollmentReferencesUnmapped` while a record cannot be recognized, and nothing is sent to a PDS. A host that held an account cannot be retired until the operator has run the retention release of this release. Neither the release nor `retire` erases anything: the inactive copies of moved accounts stay on the PDS, with their backups, and the rows of deleted accounts stay in Entryway. What the PDS holds remains the operator's responsibility.

  A global administrator releases what a drained host keeps with `node scripts/pds-registry.mjs release-retention --host <hostId> --request-file <path>` (`POST /admin/pds-registry/hosts/:hostId/retention/release`). The host must be `draining` or `disabled`, with no account placed on it, no unfinished work and no active drain run. The request file holds exactly `expectedLifecycleVersion` (as `show` prints it), `expectedObligations` (the three counts `show.retirement` printed: `retainedSources`, `reservedKeys` and `deletedAccounts`, each a whole number of at least 0), `acknowledgements` and `commandKey` (a retry key). `acknowledgements` holds exactly `returnNoLongerPossible` (a moved account cannot return to this host), `operatorOwnsPdsDataAndBackups` (the retained copies of moved accounts and of publicly departed accounts on this host, and their backups, stay with the operator; nothing is erased by the release or by `retire`) and `spacesDataNotCarried` (Spaces data on this host was not carried by the moves), each the boolean `true`. Anything else is refused with HTTP 400. If a count differs from what the host holds now, the host is not in the stated state, the version is stale or the key was used with another request, the answer is `PdsRetentionConflict` (HTTP 409) and nothing is written. Sending the same request again returns the first answer. The answer says the obligations were released by the operator and that nothing was removed from any PDS.

  After a release, `retire` no longer waits for those counts. A copy, a key or a deleted account's row that appears after the release is not covered: `retire` refuses again, and `show.retirement.retention.released.current` is `false`, until a new release states the new counts. A completed standalone signing-key reservation counts as a retained obligation of its host until released. A deleted account's row keeps naming the host after the release; it stays refused for associating a host at that address. A host that has a release cannot be enabled again: `enable` answers `PdsRetentionConflict`, and the only next step is `retire`. Neither the release nor `retire` sends anything to a PDS or erases anything. The retained copies and their backups stay on the PDS, and what happens to them is the operator's responsibility.

  `node scripts/pds-registry.mjs retirement-status --host <hostId>` (`GET /admin/pds-registry/hosts/:hostId/retirement`) shows, without changing anything, what is still placed or open on the host, the three obligation counts, the latest release and whether it still covers what exists now, and `references`: `mapped` when the reference check that `retire` runs passes, `blocked` when it finds a reference that refuses, and `unmapped` when it cannot read the authority.

  The schema gained a table for retention releases. Disposable databases are recreated.

  A signup that names a host that cannot take accounts, a draining one for example, is refused as before (`PdsLifecycleIneligible`, HTTP 409) and now leaves nothing pending: no saved signup, no claim on the email and no reservation on the host. The person can sign up again at once, naming another host. A signup refused this way before the update is cleared by the next reconciliation pass, without any request to a PDS or the directory. A signup the host refused after Entryway reserved it is read the same way: it counts as history on that host, which refuses associating a host at that address and does not refuse the host's retirement.

- 049b65c: The PDS verifier-policy fingerprint no longer includes the CA bundle digest, so updating `PDS_REGISTRY_CA_FILE` or the image's `ca-certificates` needs only a restart of every node, not a policy transition. Every node still verifies PDS TLS against the bundle it loaded, and `fingerprint.verifier.caDigest` in `/_ready` still shows which one.

  This release changes every associated host's policy fingerprint once, so it needs a coordinated cutover; see [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes). Replace all nodes together, then reauthorize every host: open each host flagged on `/admin` and follow its **Verifier policy changed** card, or run `transitionPdsPolicy`, `checkPdsHost` and `reauthorizePdsHost`, following [Reauthorize after a verifier policy change](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#reauthorize-after-a-verifier-policy-change). After that, CA updates need only restarts.

  During the cutover window, each upgraded node refuses checks, health sampling and outbound calls for every host until the policy is transitioned, and a host that is not sampled for 45 seconds opens a monitoring-stale incident, so replace the nodes quickly. Associated hosts need `transitionPdsPolicy`, `checkPdsHost` and `reauthorizePdsHost`; unassociated hosts with a recorded policy need only the transition and a new check. This applies whether the CA comes from `PDS_REGISTRY_CA` or `PDS_REGISTRY_CA_FILE`; afterwards changing either needs only a restart.

- a7ca3bb: Add protected PDS registry staging and outbound checks through `/admin/pds-registry` and `scripts/pds-registry.mjs`. Operators configure `PDS_REGISTRY_KEYRING_FILE` and, for outbound checks, `PDS_REGISTRY_TARGETS_FILE` and `PDS_REGISTRY_CA_FILE` on every node and retain all keys referenced by stored credentials and request retries. Staging requires a supported `did:plc` or `did:web` service identity and HTTPS public and internal URLs. Staged hosts remain unassociated and ineligible for placement. Change an associated host with a successor revision (see [Changing an associated host](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#changing-an-associated-host)). See [database configuration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#staging-a-pds-configuration) for protected input and staging instructions.

  A fresh authority exposes only registry administration and health endpoints. It starts in an administration-only phase until an operator explicitly activates it.

  For a fresh authority, a global administrator may explicitly attest an empty stock host and associate its checked revision with placement disabled. The stock callback check is the authenticated Entryway-to-PDS admin read using that host revision's credential. Neither the outbound result nor operator confirmation proves an inbound callback or enables account serving.

  Entryway nodes now sample registered hosts using `PDS_HEALTH_INTERVAL_MS` and `PDS_HEALTH_TIMEOUT_MS`; status shows bounded health observations. Health never changes lifecycle; new placement requires a fresh healthy sample under the serving revision. Each process logs a policy or revision conflict once while it persists, with the affected host ID and revision. Operators can configure `PDS_HEALTH_CONTACTS_FILE` for durable incident and recovery email; missing contacts and permanent delivery failures remain visible in status.

  An independent database-fenced sweep opens monitoring-stale incidents when a registered host has not produced a health sample within 45 seconds, including hosts that have never been sampled.

  After associating a verified host, a global administrator can activate fresh registry serving and restart all nodes. Global-only lifecycle commands enable, drain and retire hosts; retirement refuses unresolved references. Staged hosts and host callback tokens do not gain administrator authority.

  After a verifier policy change for an associated host, global administrators can restore outbound authorization for the same revision with a fresh passing check and `scripts/pds-registry.mjs reauthorize`. The original association and account targets remain recorded. New placement requires health observations under the current policy.

  Global administrators can permanently revoke a host's inbound callback token with `scripts/pds-registry.mjs revoke-callback`, naming any revision that carries it; every revision of that host with the same token is revoked. Registry callback tokens do not authorize administrator routes.

  For an unchanged stock PDS, use a root HTTPS public URL. Entryway retains its canonical transport URL and signs the reference PDS origin as the exact PLC service endpoint. Existing saved offers and signed attempts retain their recorded facts.

  Registry OAuth discovery advertises the exact checked protected-resource identifier for each associated host, including a staged profile's path where applicable.

  A newly completed registry signup no longer prevents associating or retiring an unrelated empty host when its retained signed genesis, placement and custody records can be mapped safely. Older signup records without the signed evidence remain blocked. Unrecognized or inconsistent records continue to block these operations. Handle changes, migrations and standalone signing-key reservations block associating or retiring any host until reference reconciliation (TECH-689) exists, so associate and enable every host before serving accounts.

- c1a2e67: `BROWSER_CLIENT_METADATA_URL` is now `PRIVATE_NETWORK_CLIENT_METADATA_URL`, and the
  configuration file key `browserClientMetadataUrl` is now
  `privateNetworkClientMetadataUrl`. The old names are ignored. Rename the setting only
  if that client's metadata document resolves to a private address; otherwise remove it.

  An invalid value now stops the node at startup, before authority activation, with an
  error naming the variable. Previously a bootstrap node started and the node crashed
  on its first start after activation.

- ad01528: Entryway now supports public return for settled `departed` accounts through the staged `#5831` incoming migration path.

  - **DID-only history admission:** Incoming arrival admits a `departed` DID only when no login binding and no active `account_departure_holds` row exist.
  - **Owner sign-in:** The owner signs in with the departed account's primary email to start the return. Entryway opens an unbound session instead of reporting that the account requires repair, and never binds the session to the departed DID.
  - **Atomic return placement:** Binding moves the account from `departed` to `provisioning`, increments `hosting_generation`, and replaces email claims, handle claims, and login bindings atomically. Entryway clears prior invite reservations only when the returning DID matches the departed account.
  - **Same-host actor reuse:** When a former staged host holds a deactivated actor, Entryway adopts its installed `#atproto` and `#atproto_kem` keys. Entryway skips `reserveSigningKey` and `createAccount` and updates the actor handle if changed.
  - **Different-host return and activation:** Returning to another managed host runs the standard staged creation flow. Activation verifies the canonical DID endpoint, `#atproto` key, and `#atproto_kem` key before restoring `active` status.
  - **Historical receipts and host retirement:** Historical `account_departures` receipts (`receipt.hosting_generation < account.hosting_generation`) remain valid audit records after return. Re-placing on `source_host_id` clears `retention.retainedSources` on that host; returning elsewhere keeps it until an operator releases retention.
  - **Schema and re-departure limits:** This change uses the existing SQLite and PostgreSQL schema with no migration. Entryway holds returned accounts (`hosting_generation >= 2`) that depart again for operator reconciliation until multi-generation settlement ships.

  See [Data model and custody: What is implemented](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) and [PDS registry operations: Inspect retirement blockers and reference reconciliation](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#inspect-retirement-blockers-and-reference-reconciliation) for operational details.

- 8acd613: `GET /_ready` now reports which process answered in a new `instance` object: `instanceId` (the per-boot ID, equal to the `x-entryway-instance` response header), `deploymentMode` (`single-node` or `multi-node`), `hostname`, and `platform`, which holds `replicaId` and `deploymentId` copied from `RAILWAY_REPLICA_ID` and `RAILWAY_DEPLOYMENT_ID`. `platform` and each of its keys appear only when the variable is set to a non-empty string; no other environment value is reported.

  `/_ready` now also exists before activation, in the `registry-bootstrap` phase, where its body is only `{"instance":{…}}`. In both phases it requires `ADMIN_PASSWORD` as Basic credentials for the user `admin` and answers a bare 401 otherwise; it answers 429 after 60 rejected credentials from one client address within 15 minutes, per process, and requests with valid credentials are not counted. After activation the existing `status`, `schema`, `pending`, and `custody` fields are unchanged.

  The `entryway.started` log line gains `deploymentMode`, `databaseBackend`, `hostname`, and the optional `platform`; `entryway.stopped` gains `hostname` and the optional `platform`. `/_readyz` is unchanged.

- 313c9aa: Entryway now settles cooperative departures keeping a user recovery key and user-key-signed departures on single-host registered accounts.

  - **Exclusion-based key attribution.** Entryway excludes current and historical hot keys (`historicalPlcRotationKeyDids`, `HISTORICAL_PLC_ROTATION_KEY_DIDS`), offline keys (`historicalPlcRecoveryKeyDids`, `HISTORICAL_PLC_RECOVERY_KEY_DIDS`), genesis keys, and custody inventory. Any other active pre-move rotation key outside verification methods qualifies as a user key.
  - **User-key-signed departures.** Verification checks the signed move against predecessor rotation keys and settles when an attributed user key signed it. Moves signed by the operator offline key or a known managed hot key without an Entryway signing record stay held instead (configure retired post-genesis hot keys in `HISTORICAL_PLC_ROTATION_KEY_DIDS`).
  - **Bounded detection without fleet scans.** Host drains run a bounded per-account departure pre-check before starting an unstarted drain move. Authenticated requests trigger a non-blocking, per-DID debounced check that contains transient PLC outages.
  - **Database migration.** Native Drizzle Kit migrations add `custody_kind` and `signer_key` to `account_departures` on SQLite and PostgreSQL. SQL `CHECK` constraints separate cooperative signing references from `signer_key`, and existing receipts default to `cooperative-plc-sign`.

  See [Departure settlement and hold behavior](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) for full settlement and hold semantics.

- c1538ce: The supported reference PDS release is now `@atproto/pds` 0.6.0, the release behind AiaB v0.8. Entryway pins its own `@atproto/pds` dependency to 0.6.0.

  - Upgrading an existing PDS data directory to 0.6.0 is a one-way migration. Back up the data directory first; do not plan to roll it back to an earlier PDS release.
  - Spaces behind Entryway is not yet supported on 0.6.0.
  - With a 0.6.0 PDS, a stale or duplicate `submitPlcOperation` is answered `400 InvalidRequest` "If-Match does not match the most recent operation" and is settled without operator recovery.

- 2f778a6: Once the registry is serving, associating or retiring a host is no longer refused because of ordinary sign-in, OAuth, password-session, security, invite or queued mail records. Browser sign-in flows, OAuth requests, tokens and grants, password sessions, security challenges, versions and limits, email-change and invite records, rate limits and queued mail of any purpose no longer count as references. A host that an account is placed on is still refused: association refuses it as referenced, and retirement answers `PdsRetirementBlocked`.

  Associating or retiring a host is also no longer refused because accounts changed a password or email, or were deactivated, reactivated or deleted on another host. A completed account action that wrote nothing about a host no longer counts as a reference, and a completed status change or account deletion counts as history on the host that served the account. A host that such an operation dealt with is still refused association as referenced, but its retirement is not refused for it.

  Associating or retiring a host is also no longer refused because an account changed its handle or an operator refreshed the custody evidence of an account. A completed handle change counts as history on the host that served the account, and a custody refresh names no host. A host that a handle change dealt with is still refused association as referenced, but its retirement is not refused for it.

  Associating or retiring a host no longer reads the copies that a managed move keeps of a moved account's repository and files, nor sign-in and session state, so its cost no longer grows with the data of moved accounts. The hosts it refuses do not change.

  Associating or retiring a host is also no longer refused because an account was moved from one host to another, by its owner or by a host drain. The destination counts as the account's host, and the source is refused because it keeps the account's inactive copy.

  Associating or retiring a host is also no longer refused because a managed move was refused by its destination when it was admitted, or because a move was abandoned before it had started, as a cancelled host drain does with the moves that have not begun. Such a move counts as history on the source and on the destination it named: it reserved, signed and wrote nothing on either, and the account stayed where it was. A host that such a move dealt with is still refused association as referenced, but its retirement is not refused for it.

  Associating or retiring a host is also no longer refused because an account returned to a host it had left, or because the destination of a move published it and then failed to create the account, so that the move created it with a second key after an operator's recovery. Such a move counts like any other move: the host the account is on is refused because the account is there, and the host it left is refused because it keeps the account's inactive copy. The key the repaired move reserved first is an unused reserved key of its destination: `show` counts it under `retention.reservedKeys`, and retiring the destination answers `PdsRetirementBlocked` while it is held.

  Associating or retiring any host is still refused while a move is unfinished. It also stays refused while an arrival claim or an external import is recorded, while a standalone signing-key reservation is unfinished or bound to an account's DID, and by any record the proof does not recognize. A completed standalone signing-key reservation counts as a retained obligation of its host until the operator releases it, and associating a host at that address stays refused. There is no schema change and no operator action is needed.

  Associating or retiring any host is no longer refused, as unmapped, because a signup was refused by a host that could not take accounts: such a signup is settled at its refusal and leaves no pending operation. A signup the host refused after a reservation counts as history on that host. The state of the synthetic test client that only the sandbox mounts (`client:` rows) is not read as a reference either.

- 80e788d: An associated PDS host can now be changed without re-enrolling it. Stage a successor revision with `node scripts/pds-registry.mjs stage-successor` (the stage request with the host's identity unchanged, `expectedRevision` set to the host's current `revision`, only the secrets you are changing, and `stagedIncomingMigration` stated explicitly, since omitting it means `false`), apply the change on the PDS and restart it, run `check` on the new revision, then `promote` it (`POST /admin/pds-registry/hosts/:hostId/promote`) with `configurationApplied` and `restartedBeforeCheck` set to `true`. `withdraw` abandons a pending successor. The host keeps its association, accounts, lifecycle and earlier revisions. Promotion leaves lifecycle unchanged but the host is excluded from new placement until two passing health samples under the new revision. `show` now reports the serving revision (`active`), the pending `candidate` and what it changes, and `unfinished` saved work to review before promoting. The same mechanism rotates the outbound PDS admin password and the inbound callback token without re-enrolling.

  Changing `stagedIncomingMigration` is a mode change: set `"modeDeclared": true` on promote exactly when the mode changes, confirming the PDS build supports it (Entryway performs no test write). A mode change is refused with `PdsModeChangeBlocked` (HTTP 409), at staging and again at promotion, while any claimed incoming migration, incoming-arrival, import, managed-move or signup reservation on the host, or standalone signing-key reservation, is unfinished; it is allowed once that work finishes. Afterwards an unclaimed offer prepared under the old revision is refused with `ArrivalDestinationChanged` and must be prepared again. Promotion of any kind leaves in-progress work pinned to the revision it started under: claimed or dispatched work on the old revision is refused and stays pending until operator recovery, and no command releases it, so check `unfinished` in `show` before promoting. `unfinished` does not count managed moves that have the host as their source; a promotion strands those the same way, and they do not block a mode change.

  `revoke-callback` now revokes the inbound token on every revision of the host that carries it, and a revoked token is never valid again on any revision. Supplying a revoked or reused inbound token when staging a successor, or promoting a candidate whose token has since been revoked on another revision, is reported as `OperationConflict` (HTTP 409). A successor that omits `inboundToken` carries a revoked token forward as revoked and can be promoted normally. The release also adds `rewrap` for registry keyring rotation (see the keyring rotation note). See [Changing an associated host](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#changing-an-associated-host).

- e908841: Registry keyring rotation is now an operator command. Add the new key to the keyring file on every node with `activeKeyId` set to it, keep the old key, and restart every node. Then run `node scripts/pds-registry.mjs rewrap --url <entryway-origin> --auth-file <operator-secret-file> --active-key-id <new-key-id>` (`POST /admin/pds-registry/keyring/rewrap`) to re-encrypt every stored host credential, of every revision, under the new key. The command prints `rewrapped`, `alreadyCurrent`, `conflicts` and `retiredReplays` counts, is safe to repeat or run concurrently, and is refused with `PdsRegistryKeyringMismatch` (HTTP 409) if the node's loaded active key differs. `pds-registry status` now also reports `activeKeyId` and `referencedKeyIds`; once only the new key is listed, remove the old key from every node and restart. An exact replay of a stage request made before the rotation then fails with `PdsHostIdempotencyConflict`. Over HTTP that replay is reported as `OperationConflict`, because `PdsHostIdempotencyConflict` shares that code. A non-zero `conflicts` count means a stored row changed while it was being re-encrypted: run `rewrap` again, then check `status` until only the new key is referenced. `rewrap` makes one transaction per stored row and its request may take longer than other commands; the CLI waits up to two minutes, and if it times out it is safe to run again.
- c7116d3: The PDS registry is now the only authority mode. Entryway no longer accepts the `AUTHORITY_MODE` environment variable or a `pds` list in the service configuration, and startup refuses a configuration that has a `pds` key. Remove both, then stage, check, attest and associate every PDS through `scripts/pds-registry.mjs` and enable it before serving accounts; hosts exist only as registry records, and `stagedIncomingMigration` is recorded on each host revision (default `false`) and changed on an associated host only by a promoted successor. A fresh authority starts in an administration-only phase until an operator activates the registry. Per-PDS admin passwords no longer authenticate Entryway administrator routes; use the global administrator password. There is no conversion from a static host list: start from a fresh database. See [database configuration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#registry-bootstrap-authority).
- ba73959: Operators who send Entryway mail through Resend can now log delivery events. Open **Clients & Settings** (`/admin/clients`) and use **Resend Email Event Logs**, or call the `org.hypercerts.entryway.admin.setResendWebhook` procedure with `{"enabled": true, "secret": "whsec_…"}`. Until it is enabled, `POST /webhooks/resend` answers `404`. When enabled, the route verifies Resend's Svix signature (five-minute tolerance) and writes one JSON log line per event for the sender address in `MAIL_FROM`: `eventId`, `eventType`, `occurredAt`, `messageId` and `recipientDomain` (omitted when the domain is not a plain host name of letters, digits, dots and hyphens). The recipient address and the subject are never logged. The route accepts at most 300 requests per minute per client address, counted before the setting is checked, so a flood can see `429` even while the receiver is disabled. Nothing is stored. No environment variable is added.

  The signing secret is stored encrypted under the registry keyring in the new `resend_webhook_settings` table, is never returned by the Admin page or `getRuntimeSettings` (which report only `resendWebhook.enabled` and `resendWebhook.configured`), is re-encrypted by `rewrapKeyring`, and counts in the keyring status `referencedKeyIds`, so a keyring that drops its key is refused at startup like any other stored credential. It requires a configured registry keyring.

  This release adds a schema migration, so it is a coordinated cutover: nodes of the previous release stop serving once the first new node migrates the database. See [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes). For setup, see [Log Resend email events](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#log-resend-email-events-optional).

- a049c9d: Managed PDS transfers can return to an earlier retained host when its most recent saved departure and inactive repository still match. The verified source snapshot replaces the retained inventory, including edits and deletions. A divergent retained baseline is refused; uncertain remote writes still require operator recovery.
- a28c0a7: An Entryway hosts the synthetic OAuth test client on the configured client origin only when `ENTRYWAY_TEST_CLIENT` is exactly `1`, and then only for the origins of the PDS hosts associated when it starts. This is Atmosphere in a Box test machinery: never set `ENTRYWAY_TEST_CLIENT` in a deployment. Unset or any other value mounts no test client. Consent and session checks are unchanged either way.
- 261c10a: Start Entryway with variables instead of a configuration file. Every required
  service setting now has a variable, and a set variable overrides the same key
  in the file. `SERVICE_CONFIG_PATH` is optional and has no default path: without
  it, every setting comes from variables.

  Generate a consistent set with `node scripts/generate-secrets.mjs`. It prints the
  variables on stdout and the PLC recovery private key on stderr; store that key
  offline and never set it on the service.

  | Variable                 | Required | Example                                                                  |
  | ------------------------ | -------- | ------------------------------------------------------------------------ |
  | `OAUTH_ISSUER_URL`       | yes      | `https://entryway.example.org` (never change it after the first account) |
  | `SERVICE_DID`            | yes      | `did:web:entryway.example.org`                                           |
  | `OAUTH_CLIENT_URL`       | yes      | `https://app.example.org`                                                |
  | `SERVICE_HANDLE_DOMAINS` | yes      | `.users.example.org` (comma-separated)                                   |
  | `PLC_DIRECTORY_URL`      | yes      | `https://plc.directory`                                                  |
  | `JWT_SIGNING_KEY_JWK`    | yes      | one-line secp256k1 JWK from the generator                                |
  | `JWT_PUBLIC_KEY_HEX`     | yes      | from the generator                                                       |
  | `PLC_ROTATION_KEY_HEX`   | yes      | from the generator                                                       |
  | `PLC_ROTATION_KEY_DID`   | yes      | from the generator                                                       |
  | `PLC_RECOVERY_KEY_DID`   | yes      | from the generator                                                       |
  | `OAUTH_DPOP_SECRET`      | yes      | from the generator                                                       |
  | `BETTER_AUTH_SECRET`     | yes      | from the generator                                                       |
  | `ADMIN_PASSWORD`         | yes      | from the generator; also the content of the CLI `--auth-file`            |
  | `INVITE_CODE_REQUIRED`   | no       | `true` or `false` (default `false`)                                      |

  A missing or empty required variable, a `JWT_SIGNING_KEY_JWK` that is not a JSON
  object, or an `INVITE_CODE_REQUIRED` other than `true` or `false` stops startup
  with `InvalidServiceConfiguration`. The message names the variable and never
  includes its value. An empty `ADMIN_PASSWORD` still stops startup with
  `InvalidAdministratorConfiguration`. `OAUTH_ISSUER_URL` must use `https`. A file
  that cannot be read, or is not a JSON object, fails with
  `InvalidServiceConfiguration` as well.

- 48c9e6e: - Emails shared by several accounts no longer produce `AccountSelectionRequired` (409) outside the post-OTP account chooser.
  - Password login with a shared email returns the ordinary invalid-credentials error.
  - Standard-client password reset for a shared email answers like an unknown email and sends no mail; use the account handle or DID to sign in.
  - Signup for a shared email returns `AccountExists`.
  - Endpoints that identify an account by DID or handle, including administrator account parameters, reject email addresses with `InvalidRequest` (400).
  - `com.atproto.identity.resolveHandle` resolves handles only.
  - The login and account-console choosers now share one layout: each linked account has its own "Continue with this account" button and shows its status.
- ee8d79c: Add an Admin-configured sign-in code policy, cleaner code entry, and an email typo suggestion. No environment variables are involved and defaults keep today's behavior.

  - **Code policy.** On **Clients & Settings** (`/admin/clients`) or through `updateRuntimeSettings`, set `otpLength` (an integer from 4 to 12, default 8) and `otpCharset` (`numeric` or `alphanumeric`, default `numeric`; alphanumeric codes use upper-case `A-Z` and `0-9`). Entryway reads them each time it issues a code, so a change needs no restart, and codes already sent still verify. Values outside these rules are rejected with `InvalidRequest`. A code page shown again after a change uses the new length and characters. Codes shorter than 8 characters are weaker: each code allows 5 attempts. Recovery and account-confirmation codes, and XRPC email proof tokens, stay eight digits.
  - **Code entry.** The sign-in code page and the incoming-migration code field follow the policy (cell count, `inputmode`, length limits), drop characters the policy does not allow as people type, and spread a pasted code such as `1234-5678` across the field. The recovery code fields keep their fixed eight-digit codes and only gain the same filtering and paste spreading. Typed letters are matched case-insensitively.
  - **Email typo suggestion.** The sign-in email form offers `gmail.com`, `hotmail.com`, `outlook.com`, `yahoo.com` or `icloud.com` when the domain is one edit away (for example `gmial.com`). The person can accept the correction or keep what they typed; Entryway never changes an address on its own. Trusted-client `branding.css` can theme the banner with `--email-typo-bg`, `--email-typo-border` and `--email-typo-foreground`.

- b7a4211: Staged incoming migration no longer calls `com.atproto.server.reserveSigningKey`
  on the destination PDS. Entryway creates the deactivated account first, then
  reads the repository key the destination installed from
  `com.atproto.identity.getRecommendedDidCredentials` and saves it before binding.
  This matches the upstream entryway migration support
  ([atproto #5831](https://github.com/bluesky-social/atproto/pull/5831)), which
  always creates fresh keys when an entryway migrates an account in. The default
  two-update path still reserves its keys before creation.

  The creation request is now the staged arrival's first request to the host and
  carries the host placement eligibility check. A lost creation response still
  needs operator recovery approval; once the creation is observed, a retry
  re-reads the installed key without creating the account again. A destination
  that later reports a different key records `saved-key-differs` and returns
  `OperationRecoveryRequired` for operator recovery.

  No schema migration is included. Staged mode is limited to the test profile
  today. A staged arrival that reserved a key under an earlier release and has not
  been created keeps its saved key. Only a destination that honours that
  reservation completes it; an upstream PDS with #5831 installs a fresh key, so
  the arrival records `saved-key-differs` and needs operator recovery. One
  interrupted during that earlier reservation returns `OperationRecoveryRequired`
  and needs operator reconciliation. See
  [staged mode](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/incoming-migration.md#staged-mode).

- 21be546: Change an associated PDS to staged mode with a successor revision promoted with `modeDeclared: true` (see [Changing an associated host](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#changing-an-associated-host)) when its build supports deactivated incoming account creation through Entryway. Users can transfer their repository and blobs while their DID still resolves to the source, then authorize one final PLC update. Preparation preserves existing rotation keys by default and accepts an explicit list to retire at cutover.

  Before signing, use the ordered rotation keys on the saved arrival. If a source update supersedes an interrupted cutover, the owner can reapprove it after the operator isolates the dispatcher, drains the request and authorizes recovery for that attempt.

- c2fa525: Require actual strings for registration and shared signup/invitation email inputs instead of coercing arrays or objects. Email addresses are still trimmed and lowercased, but must now pass Zod's built-in email validation, fit within 254 characters and have a local part no longer than 64 characters. Previously accepted malformed addresses are rejected.

  Registration input now rejects undeclared fields. Callers must pass only `email`, `handle`, `pdsId`, optional `recoveryKey` (which may be null) and optional `inviteCode`; protocol adapters remain responsible for extracting these fields from larger requests. This incompatible development contract does not change hosted-handle, PDS, invitation or PLC-key policy.

- 1b637da: Refresh the sign-in, account choice, consent, account management, account creation and incoming migration screens with the Certified presentation while retaining their existing sign-in and account actions. The home page, service-unavailable page, application return page and account status notices use the same presentation. Account settings now separates account, device, and app controls into dedicated views, with selected-account navigation on desktop and mobile.
- d1da4a8: Add Admin UI management for whitelisted OAuth clients (`trusted_clients`) and runtime settings (`runtime_settings`), and support white-label `branding.css`, light/dark `favicon_url` / `favicon_url_dark`, `theme_color` / `theme_color_dark`, `brand_color`, and automatic light/dark mode styling on Entryway authentication and consent pages.

### Patch Changes

- 2a59ac8: A refused admin action now says what was wrong, such as an inbound callback token in the wrong format, a missing registry verifier, or activation before any PDS host is associated, instead of "Invalid admin request" or "Registry request conflicts with existing state". The error is also written to the browser console and logged by the node with its failure code.

  The "public trust variables" panels now print `PDS_ENTRYWAY_PLC_ROTATION_KEY`, the name the PDS reads. A PDS configured with the previously shown `PDS_ENTRYWAY_PLC_ROTATION_KEY_K256_PUBLIC_KEY_DID` does not start; rename the variable.

- 9af9f31: Claiming a prepared incoming arrival whose destination host changed revision, public URL or `stagedIncomingMigration` mode since preparation now fails with `ArrivalDestinationChanged` (HTTP 409), telling the user to prepare the arrival again. A host that is only temporarily unavailable on the saved revision still returns `PdsLifecycleIneligible` with the "try again later" message.
- 0d4a5b1: Fix primary email changes in the account console so users can enter the eight-digit codes delivered to both the current and new email addresses. XRPC email-proof requests retain their full-token contract.
- 92bb3e1: Browser forms for managed PDS migration, recovery-email enrollment, account deletion, and backup recovery now retain the email-proof challenge selector separately from the visible code. The server combines them for verification; default protocol/XRPC proof-token behavior is unchanged.
- 85f97b2: Entryway now matches the `Basic`, `Bearer` and `DPoP` authorization schemes without regard to case, as a stock PDS does (`@atproto/pds` 0.5.36). A request that sends `bearer` or `dpop` is authenticated the same way as one that sends `Bearer` or `DPoP`. Previously Entryway answered such a request with `401 AuthRequired`, or did not recognise a tracked migration credential, on the routes it serves itself. Token validation is unchanged. Administrator `Basic` credentials are still compared in constant time, and only the scheme name is case-insensitive.
- 35bce0a: Account security: a stored email, SMS or PLC-operation challenge whose recorded hash is truncated, non-hex, empty or of a legacy length no longer raises an unhandled error (HTTP 500) when its code is checked. The challenge now fails closed as `InvalidToken` and counts as a failed attempt, exactly like a wrong code. No configuration or operator action is required.
- 6c302ad: Entryway now answers `/.well-known/change-password` with a redirect to the account password page (`/account/manage/password`). A 0.6.0 PDS behind Entryway redirects that path to Entryway, and password managers use it. Route the path to Entryway at any front proxy that serves it.
- af84f7c: - PostgreSQL: a backend that dies while its connection is checked out no longer raises an unhandled `error` event, and connections that received a FATAL reply are discarded instead of returned to the pool.
- ddb54e3: For operators investigating a retained-host migration, return the stable `CustodyConflict` code on a custody mismatch and record that safe code in the request failure log instead of `RequestFailed`.
- b69cd81: The reconciliation worker no longer turns an in-flight cooperative departure into a permanent hold.

  Between a migration tool's PLC submission and its source deactivation, the PLC update already points away while the source PDS is still active. A reconciliation pass in that window previously recorded a `source-pds-not-deactivated` hold, which never resolves, so the account stayed `active` with its old credentials usable. Reconciliation (the 30-second worker and `POST /admin/reconcile` without a body) now reports `{ "status": "deferred", "reason": "source-pds-not-deactivated" }` while the PLC directory's time for the move is within 15 minutes of Entryway's clock, and settles the departure on a later pass once the source is deactivated. A source still active after 15 minutes is held as before, and other partial moves are held immediately.

  See [Departure settlement and hold behavior](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented).

- 6f78655: Starting a host drain holds the deployment-wide PostgreSQL authority lock for less time on a host with many accounts: the start writes its drain items in statements of up to 500 rows instead of one statement per account. Drain behavior, configuration and the schema are unchanged.

  Each drain worker pass, and the completion of a drain, ask the database only for the accounts that still need a drain item, instead of reading every live account and every departure hold of the host and comparing them with the run's items in the node.

  A drain worker pass asks the database only for the open drain items whose account carries a departure hold on its current hosting generation, instead of reading every open item of the run and looking up the holds for all of them.

  Reading a drain's status — on every worker pass, through `getPdsDrain` and on the admin host page — counts the run's items in the database and reads at most the 50 reported errors, instead of reading every item of the run. Drain start, completion and cancellation, and the cancelled runs a worker pass is still finishing, get their counts the same way. The answers are unchanged.

- b34deec: - A graceful stop no longer runs to `SHUTDOWN_TIMEOUT_MS` and exits `1` when a proxy or client keeps reusing a kept-alive connection, for example an ingress that probes `/_readyz`. Responses sent while draining now carry `Connection: close`.
- bd2ed05: Allow a verified empty repository to complete an external transfer, while checking the imported record count against the saved repository and validating its source signature.
- 8349747: Keep registration reconciliation isolated when multiple accounts share an email, and allow a verified email change to retain active migration reservations owned by that destination account. Other owners, mixed-owner reservations, and reservations whose owner no longer verifies the destination remain blocking.
- 16c88d2: Complete local and PDS handle updates when PLC publication has been acknowledged but custody evidence is temporarily unavailable. Persist the pending evidence refresh atomically with the local handle update so reconciliation can refresh it later without publishing the handle change again. Pre-publication evidence checks, authority conflicts and execution fences remain enforced.
- 7ddf43c: Accept hosted handle domains configured with or without a leading dot while requiring a dot boundary between the account label and the domain. Valid hosted handles now work with either configuration spelling, and lookalike suffixes without that boundary are rejected. Existing single-label and 3-to-18-character limits remain unchanged.
- 1dbc3d4: The admin and signed-in account screens now use the Hypercerts theme, fonts,
  logo and favicon, served by Entryway from `/hypercerts/`. Sign-in and consent
  screens keep the Certified identity and trusted-client branding.

  Dark mode is repaired on every screen: inputs, one-time-code cells, badges,
  banners and error messages follow the dark palette instead of staying light.

- 30a8d2d: Images built with `--build-arg ENTRYWAY_REVISION=<40-hex commit>` now report that commit as `fingerprint.application.revision` in `/_ready` and in the `entryway.started` log line. When both are valid, the baked value wins over `RAILWAY_GIT_COMMIT_SHA`; without it, Railway git deployments still report `RAILWAY_GIT_COMMIT_SHA`. Do not set `ENTRYWAY_REVISION` as a service variable: it would make a node report a commit it was not built from.

  The field is informational. Nodes can be upgraded one at a time, and nodes with and without a baked revision can serve together; their `fingerprint.digest` differs until both run the same image.

- b163997: For operators recovering pending incoming arrivals, internal reconciliation now resumes an accepted unpublished PLC handoff before destination creation when both admissions are saved. Recovery at the exact saved destination move continues without republishing the handoff or requiring a new source credential. Uncertain writes still require operator isolation and drain approval; this does not expose public migration routes or activate pending accounts.
- 594c203: For maintainers assembling dormant incoming migration, destination creation now
  receives the signed PLC move rather than an unsigned variant. This fixes the
  internal payload contract; it does not qualify full stock-PDS migration.

  Internal behavior before public wiring:

  - The destination move is journaled and dispatched as the signed operation the
    PLC directory will publish. An interrupted attempt re-dispatches those exact
    bytes rather than an unsigned variant of them.
  - A journaled operation's CID now matches the directory head, because both cover
    the signed bytes. Recorded bytes and their CID agree, so an exact retry remains
    idempotent.
  - A PLC signature is public data. It is no longer mistaken for private key
    material, and a journaled operation must now carry one; private key material is
    still refused.

  No schema change, public route or readiness claim is added by this change.

- 6f2951a: Public incoming migration admission now respects existing active DID transfer claims and retains its own claim until verified activation completes. Managed moves also use the shared claim to exclude competing transfers for the same DID. Pending arrivals admitted before this change require coordinated recovery before completion if they have no active claim.
- b6a0e2c: A schema upgrade interrupted after its migrations committed but before the schema identity was advanced (a crash or a lost connection) can now be finished by restarting the new release; before, both releases refused to start and only a backup restore recovered. Startup creates a small bookkeeping table, `schema_identity_cutover`; no schema migration is included. On SQLite the restart still refuses while `PRAGMA foreign_key_check` reports violations; fix those rows first. Only upgrades started by this release or later record the cutover; a database already left interrupted by an earlier build still needs the backup. The previous release still cannot start on a migrated database; restore the backup to go back.
- 4022618: The public Entryway landing page now links directly to sign-in and account settings instead of advertising the test application and test mailbox. No configuration changes are required.
- e93ec1a: Legacy credentials: `com.atproto.server.revokeAppPassword` now trims leading and trailing whitespace from the supplied app password name, matching app password creation so whitespace-padded names revoke the matching app password and its sessions instead of returning silently. No configuration or operator action is required.
- 7ee658a: Verified email sign-in now shows a repair-required page when the email belongs to an existing non-provisioning account without an established identity binding, rather than offering signup. Genuinely new emails still continue to signup.
- 0d182f7: Managed migration retains the source repository key from the original PLC predecessor and verifies the saved source snapshot against it during recovery. If that key evidence is missing or the signature does not match, the move remains pending for operator inspection.
- 94339be: Prevent managed PDS moves and incoming transfers from simultaneously claiming the same DID. Pending managed moves retain their claim until verified completion or terminal placement refusal; ambiguous retries require the saved migration challenge. Retained PDS data is not automatically reused.
- badc965: Bound PLC custody audit reads to 15 seconds, cancelling stalled requests even when the response body is incomplete. Timeouts are treated as temporary evidence outages: acknowledged registration can complete while retaining its existing pending custody refresh. PLC writes and uncertain-write recovery requirements are unchanged. No operator configuration change is required.
- f13e7f2: PostgreSQL: a database operation whose callback throws an error with a cyclic `cause` chain now rolls back, releases the connection, and rejects with that error instead of looping indefinitely during error classification and hanging the Node.js event loop. No configuration or operator action is required.
- f151819: PostgreSQL shared authority and Better Auth transactions explicitly use `READ COMMITTED`, even when the database session has a different default isolation level. This ensures an advisory-lock waiter observes the preceding authority transaction's commit. No operator action is required.
- 2642fda: Ordinary verified email changes preserve existing Better Auth browser sessions on the previous shared user instead of revoking that user's sessions. The changed DID is atomically rebound to its verified destination user; existing sessions are not migrated to that user. DID-scoped OAuth and legacy credentials are still revoked, and recovery, password, and other security-revocation flows retain their existing browser-session revocation behavior.
- e93ec1a: PDS registry: `GET /admin/pds-registry/hosts/:hostId` no longer reports a stale `outbound.pending: true` check status after policy, trust, staged revision, or receipt lifetime drifts before completion. Stale pending attempts are now invalidated and reported as `outbound.pending: false`. No configuration or operator action is required.
- 036aba1: The registry, arrival and account error codes `PdsModeChangeBlocked`, `PdsSuccessorIdentityChanged`, `PdsRegistryKeyringMismatch`, `PdsLifecycleIneligible`, `ArrivalDestinationChanged`, `AccountSelectionRequired` and `RequiredSignerUnavailable` are now returned in the response body (and logged) as documented. The shared error handler previously replaced them with `RequestFailed`.
- e6237f3: Ordinary email changes, recovery to a replacement email, and administrator repair now reject a destination already claimed as another DID's primary email. Authorized migration/import can still preserve shared primary-email associations.
- 12e368b: A migration tool can now deactivate the old account on a managed PDS after moving the DID away from Entryway.

  After the PLC move, the managed PDS forwards the tool's `com.atproto.server.deactivateAccount` to Entryway with a service token signed by the account's former repository key. Entryway checked that token against the moved DID document, which names the destination's key, and refused it with `401 InvalidToken`, so the source stayed active and the departure never settled. Entryway now accepts the former key for this one method, only while the DID names a PDS outside every managed host and only with the key of the PLC operation on the account's managed host that the move followed. Such a request cannot set `deleteAfter`, so it never schedules erasure of the retained copy. Other methods, and accounts that have already departed, are unchanged. If the source host is retired, dissociated or has no PLC endpoint, or the PLC directory is unreachable, the tool still gets `401 InvalidToken` and the departure needs operator reconciliation.

  See [Departure settlement and hold behavior](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented).

- e37b9df: Allow retiring a PDS host after releasing retention when the host holds deleted accounts created through registry signup or moved in by a managed migration. Previously, the host-reference proof classified those signup and move reservations as active placements rather than retention obligations, blocking retirement even after `releasePdsRetention` covered `deletedAccounts`.
- 3b39d45: Service credential replay tracking now distinguishes `(did, jti)` pairs unambiguously. Previously, within the 300-second service token replay window, a valid service credential whose `jti` contained a colon could collide with a previously admitted pair and be rejected as `401 InvalidToken` (`Replayed service credential`). No configuration change is required. Replay records written before an in-place upgrade keep the old key format, so a service token that the old instance already used is not detected as a replay and can be used once more before it expires (tokens live at most 300 seconds). On a multi-node rollout this lasts until the old nodes are replaced and the tokens they admitted have expired.
- 3ad1d45: Keep shared-email sign-in and account actions tied to the selected account when a mailbox changes. A person can choose another email while continuing the same application authorization request; the switch redirects to the application's original authorization request, or to the ordinary /login page (keeping any account hint) outside an application sign-in, so a reload resumes the new sign-in instead of failing on a retired page. Reopening the authorization URL after verifying a code resumes at the consent, account choice or signup page without sending another code. Restarting an expired authorization asks for renewed proof with a fresh per-flow code budget; it never signs straight into a remembered hinted account.

  Reopening an expired authorization from the same browser returns an `access_denied` callback to the requesting application so it can start a new request.

  The one-active-attempt and stale-binding guarantees take effect once every serving node runs this version; complete the upgrade on all serving nodes.

- 2f34838: “Confirm it's you” shows the selected account's DID even when accounts share a primary email. The account chooser wraps long identifiers without hiding any characters. No configuration changes are needed.
- 08dbf9d: For operators, fix sign-in code resends so that only the latest code remains valid, including when codes are issued in the same millisecond. No configuration change is required.
- 19d4297: A staged host nominated by a root URL such as `https://pds.example/` is now identified by its origin, `https://pds.example`, as its OAuth protected-resource identifier and as the PLC service endpoint published for new accounts, imports, managed moves and incoming arrivals, the same form a stock host publishes. A host nominated with a path keeps that exact URL. Verify that the PDS publishes the origin as its `resource`.
- 15df074: Restore the automatic in-place Drizzle upgrade path for existing pre-migration databases deployed on PR #88 through PR #101 (before TECH-690 B1 and the admin interface).

  - Anchored the Drizzle `baseline` migration at the PR #88–#101 schema and split the TECH-690 B1 departure storage schema changes into a dedicated forward migration ahead of `admin_interface`.
  - Bridged both PR #88–#101 and TECH-690 B1 pre-migration `schema_identity` hashes into `__drizzle_migrations` on startup so existing PostgreSQL and SQLite deployments upgrade without data loss instead of failing with `SchemaConflict`.
  - Paused SQLite foreign-key enforcement around Drizzle table-rebuild migrations and verified `PRAGMA foreign_key_check` immediately after commit so populated SQLite databases with foreign-key children upgrade safely.

- 707a379: Managed PDS transfers now verify that the retained source is inactive at the saved repository head before committing the new placement. If that observation fails, the transfer remains pending for operator reconciliation.
- 8600963: Browser clients that call Entryway's XRPC routes directly, such as web migration
  tools, or that resolve a hosted handle through `/.well-known/atproto-did`, need
  CORS headers that Entryway does not send. Put a reverse proxy in front of
  Entryway that adds them to `/xrpc/*` and `/.well-known/atproto-did`, including
  the `Access-Control-Expose-Headers` that let clients read `DPoP-Nonce`,
  `WWW-Authenticate` and `Retry-After`; leave `/oauth/*` and the account pages
  unchanged. See the reference Caddy configuration in the
  [deployment guide](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md#browser-access-to-xrpc).

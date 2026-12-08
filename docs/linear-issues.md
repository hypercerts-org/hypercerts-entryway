# Linear issue catalogue

Status: proposed issue bodies for the Mini Entryway project. Updated: 2026-09-30.
Read the [project plan, glossary and milestone criteria](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/delivery-plan.md) first.
Planning keys I01–I24 are not real Linear issue identifiers. All issues start as proposed.

Each entry can become one Linear issue. Copy its metadata, existing components, work and acceptance sections.
Apply blocking relationships after creation. Code links target the proposed GitHub `main` branch and may not resolve before publication.
Directories identify areas of responsibility; new modules belong inside those areas and are not claimed to exist.

## Core references

Read these references when preparing the existing Linear project and when changing a shared contract:

1. [Lexidraw: Entryway architecture and authorization flows](https://lexidraw.app/s/kandake.africa/3mvrtiqigo32i).
2. [Lexidraw: spike architecture, data model and custody](https://lexidraw.app/s/did%3Aplc%3Alrphxvv25aibthe7xoc2eeyy/3mwlv6d5ddp23).
3. [Repository architecture](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md) and [data and custody design](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md).
4. [Spike reuse assessment](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/reuse-assessment.md) and [imported source mapping](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/source-map.json).
5. [Local test guide](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/testing.md) and [acceptance plan](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/plans/local-acceptance.md).

The diagrams are core design references, not proof that every depicted capability is implemented.
Use the repository documents for current scope and recorded open decisions.
Resolve any conflict in a decision record reviewed by both developers.

## Shared completion contract

Every issue requires human review, current acceptance evidence and updated affected documentation.
All runtime/build/test execution occurs in AiaB. Do not patch the PDS, broaden scope to social login,
copy secrets into reports, or claim a transfer using the private test service is standard-tool acceptance.
Keep source behaviour that is already correct and preserve existing transaction/recovery guarantees.
For cross-domain changes, agree contracts with the other owner before implementation.

<a id="i01"></a>

## I01 — Record a fresh baseline and acceptance matrices

**Milestone:** M1 · **Owner:** A · **Priority:** P0

**Labels:** `integration`, `acceptance` · **Blocked by:** None

### Code focus

- [Local harness](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/local.sh) — `tests/local.sh`.
- [Test plans](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/tests/plans) — `tests/plans`.
- [Contract scenarios](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/tests/contracts) — `tests/contracts`.

### Already present from the spike

The pinned AiaB harness, Mailpit integration, independent browser client and imported contract/resilience scenarios already exist.

### Work to complete

Run the current baseline inside AiaB and classify the evidence. Create three matrices under tests/plans for product parity, protocol contracts and interoperability.

### Acceptance criteria

- [ ] A fresh run records revision, dependency versions, environment and per-suite results; failures and skips stay visible.
- [ ] Every required product/protocol/migration row has an owner, evidence location and current status.
- [ ] A second isolated run can be started without previous test accounts or stored data; no historical result is reported as a new pass.

### Supporting protocol documentation

- [OAuth specification](https://atproto.com/specs/oauth) — Protocol requirements for client authorization and tokens.
- [XRPC specification](https://atproto.com/specs/xrpc) — HTTP methods, errors and service authentication.
- [Account migration guide](https://atproto.com/guides/account-migration) — Transfer steps and existing tools; these detailed mechanisms are guidance and may evolve.

<a id="i02"></a>

## I02 — Agree domain contracts and enforce dependency rules

**Milestone:** M1 · **Owner:** A; B reviews · **Priority:** P0

**Labels:** `integration`, `reuse-extract` · **Blocked by:** I01, I23, I24

### Code focus

- [Core contracts](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-core/src) — `packages/entryway-core/src`.
- [Dependency checker](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/scripts/check-architecture.mjs) — `scripts/check-architecture.mjs`.
- [Runtime composition](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/index.mjs) — `packages/entryway-service/src/compatibility/index.mjs`.

### Already present from the spike

Typed core ports and a dependency checker are present. Runtime composition still uses MJS compatibility modules.

### Work to complete

Record the Accounts, Access, Identity and PDS fleet contracts. Define transaction and adapter ownership before moving orchestration. Extend dependency checks as modules move.

### Acceptance criteria

- [ ] Both developers approve typed inputs/outputs, stable errors, actor proof, transactions, retries and examples for the shared contracts listed in M1.3.
- [ ] New domain code cannot depend on SQL, web handlers or provider internals; transitional MJS scope is identified honestly.
- [ ] Owned paths and shared-file review rules allow both workstreams to proceed without editing the same orchestration module by default.
- [ ] Confirm that the production PDS runs without custom middleware or route changes. Inventory private OAuth-provider APIs still used by Entryway; replace them with supported interfaces or record a jointly approved upstream change before acceptance.

<a id="i03"></a>

## I03 — Decide custody and the standard-tool migration contract

**Milestone:** M1 · **Owner:** B; A reviews · **Priority:** P0

**Labels:** `identity`, `investigation` · **Blocked by:** I01, I23

### Code focus

- [Custody model](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-core/src/identity/custody) — `packages/entryway-core/src/identity/custody`.
- [Signing adapters](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/identity/signing) — `packages/entryway-service/src/features/identity/signing`.
- [Public XRPC routes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/xrpc.mjs) — `packages/entryway-service/src/compatibility/xrpc.mjs`.
- [Current custody design](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md) — `docs/data-custody.md`.

### Already present from the spike

Public custody validation, protected signer interfaces and a transfer between controlled test accounts exist. The current test setup assumes user-held recovery authority and custom source endpoints.

### Work to complete

Write decisions under docs/decisions for supported custody, key priority and incoming/outgoing tool flows. Inspect known reference PDS contracts rather than propose PDS changes.

### Acceptance criteria

- [ ] Selected unmodified tools and versions, public endpoints, credential requirements and required DID proofs are specified.
- [ ] New/imported account custody, recovery authorities, transfer approval and departure rules are approved by both developers.
- [ ] Create-then-deactivate and PLC publication ordering are documented; the investigation produces executable cases and owned follow-up work, not an unsupported compatibility claim.
- [ ] Define departure with the original Entryway offline or refusing assistance: recovery-key holder and priority, available repository/blob copies, destination credentials, and limits for accounts without independent recovery authority. Do not claim independent recovery for unsupported cases.

### Supporting protocol documentation

- [Account hosting specification](https://atproto.com/specs/account) — Account status, hosting and migration requirements.
- [Account migration guide](https://atproto.com/guides/account-migration) — Transfer steps and existing tools; these detailed mechanisms are guidance and may evolve.
- [Account recovery guide](https://atproto.com/guides/account-recovery) — Rotation keys and recovery when a host is unavailable.

<a id="i04"></a>

## I04 — Extract atomic account binding and Access proof contracts

**Milestone:** M2 · **Owner:** A · **Priority:** P0

**Labels:** `accounts`, `reuse-extract` · **Blocked by:** I02, I03, I24

### Code focus

- [Account ports and rules](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-core/src/accounts) — `packages/entryway-core/src/accounts`.
- [Account storage](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/accounts/storage) — `packages/entryway-service/src/features/accounts/storage`.
- [Existing security coordination](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/account-security.mjs) — `packages/entryway-service/src/compatibility/account-security.mjs`.
- [Schema regression cases](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/contracts/account-schema.test.mjs) — `tests/contracts/account-schema.test.mjs`.

### Already present from the spike

DID-primary schema, unique claims, verified-user binding, freshness checks and transactional storage already exist.

### Work to complete

Isolate Better Auth identity/session access in a documented adapter. Expose verified actor proof to Accounts while preserving atomic email, binding and claim operations.

### Acceptance criteria

- [ ] DID remains the account key; current email/user cardinality is preserved unless an approved decision changes it.
- [ ] Binding, email updates and reservations remain atomic under competing requests and rollback.
- [ ] Revoked/expired/wrong-user proofs are rejected; migrated identities cannot be claimed from email matching alone.
- [ ] Apply the I24 decision to duplicate-email incoming migration, signup, email changes and account selection. Never merge DIDs or infer DID control from a matching email.

### Supporting protocol documentation

- [DID specification](https://atproto.com/specs/did) — Account identity, public keys and the current PDS address.
- [Account hosting specification](https://atproto.com/specs/account) — Account status, hosting and migration requirements.

<a id="i05"></a>

## I05 — Extract identity operations behind custody-aware ports

**Milestone:** M2 · **Owner:** B · **Priority:** P0

**Labels:** `identity`, `reuse-extract` · **Blocked by:** I02, I03

### Code focus

- [Existing signers](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/identity/signing) — `packages/entryway-service/src/features/identity/signing`.
- [Public custody storage](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/features/identity/storage/migration-custody.ts) — `packages/entryway-service/src/features/identity/storage/migration-custody.ts`.
- [Provisioning and handle algorithms](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/accounts.mjs) — `packages/entryway-service/src/compatibility/accounts.mjs`.
- [Custody tests](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/contracts/migration-custody.test.mjs) — `tests/contracts/migration-custody.test.mjs`.

### Already present from the spike

PLC signing, public key inventory, reserved-PDS-key provisioning and handle update sequences already exist.

### Work to complete

Extract permitted identity operations and signing authorization. Generalize custody metadata limited to the test setup without copying repository private keys into Entryway.

### Acceptance criteria

- [ ] Provisioning/handle operations preserve the reference PDS call sequence and recover unknown remote outcomes.
- [ ] Only approved actors can request signed operations; public inventory rejects private material.
- [ ] Custody records reflect supported account modes and preserve required key history; the PDS retains its repository private key.

### Supporting protocol documentation

- [DID specification](https://atproto.com/specs/did) — Account identity, public keys and the current PDS address.
- [Account recovery guide](https://atproto.com/guides/account-recovery) — Rotation keys and recovery when a host is unavailable.

<a id="i06"></a>

## I06 — Implement the public incoming-migration API

**Milestone:** M2 · **Owner:** B; A supplies binding adapter · **Priority:** P0

**Labels:** `pds-fleet`, `implementation` · **Blocked by:** I04, I05

### Code focus

- [Existing migration-facing routes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/xrpc.mjs) — `packages/entryway-service/src/compatibility/xrpc.mjs`.
- [Typed workflow](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/workflows/migration) — `packages/entryway-service/src/workflows/migration`.
- [Source and target adapters](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/pds-fleet/adapters) — `packages/entryway-service/src/features/pds-fleet/adapters`.
- [Migration permission cases](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/contracts/migration-boundary.test.mjs) — `tests/contracts/migration-boundary.test.mjs`.

### Already present from the spike

Public routes, a typed workflow with stored progress, target PDS adapter and client for the source test service exist. Current incoming authentication assumes a hosted account and rejects service authentication.

### Work to complete

Implement the agreed public contract and source-DID ownership check. Separate existing-account authorization from incoming-account admission. Keep the controlled source service for testing only.

### Acceptance criteria

- [ ] The selected tool can perform the public flow without private test-service calls, operator SQL or custom tool patches.
- [ ] Invalid source proof, conflicting identity claims, wrong target and replayed admission are rejected with defined errors.
- [ ] Destination binding, remote operations and retry state are coordinated durably using the unchanged PDS.

### Supporting protocol documentation

- [XRPC specification](https://atproto.com/specs/xrpc) — HTTP methods, errors and service authentication.
- [Account migration guide](https://atproto.com/guides/account-migration) — Transfer steps and existing tools; these detailed mechanisms are guidance and may evolve.
- [Account hosting specification](https://atproto.com/specs/account) — Account status, hosting and migration requirements.

<a id="i07"></a>

## I07 — Prove independent incoming migration and post-move OAuth

**Milestone:** M2 · **Owner:** B; A reviews login evidence · **Priority:** P0

**Labels:** `integration`, `acceptance` · **Blocked by:** I06

### Code focus

- [Existing controlled migration test](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/flows/external-migration.md) — `tests/flows/external-migration.md`.
- [Fixture coordinator](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/support/external-migration.mjs) — `tests/support/external-migration.mjs`.
- [Destination browser proof](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/browser/external-migration.spec.mjs) — `tests/browser/external-migration.spec.mjs`.
- [Independent client scenario](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/browser/browser-oauth.spec.mjs) — `tests/browser/browser-oauth.spec.mjs`.

### Already present from the spike

Fixture transfer and post-transfer browser checks are reusable assertions. They do not run an unmodified migration tool today.

### Work to complete

Add a separate standard-tool flow under tests/flows and an executable harness using synthetic identities and public endpoints. Keep its reports distinct from reports from controlled migration tests.

### Acceptance criteria

- [ ] A fresh source account migrates via the pinned unmodified tool using normal credentials; record the exact invocation and result.
- [ ] DID, record content/CIDs and blobs are checked at destination; identity resolution and hosting agree.
- [ ] Destination OTP login, independent client authorization, PDS write and refresh pass; actual cutover observations and failure cases are recorded.

### Supporting protocol documentation

- [Account migration guide](https://atproto.com/guides/account-migration) — Transfer steps and existing tools; these detailed mechanisms are guidance and may evolve.
- [OAuth client implementation guide](https://docs.bsky.app/docs/advanced-guides/oauth-client) — Independent client discovery, authorization and identity checks.
- [Repository specification](https://atproto.com/specs/repository) — Signed data and repository commits.

<a id="i08"></a>

## I08 — Complete ePDS consent and fresh-login behaviour

**Milestone:** M3 · **Owner:** A · **Priority:** P0

**Labels:** `access`, `implementation` · **Blocked by:** I02, I04

### Code focus

- [Current browser flow](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/auth.mjs) — `packages/entryway-service/src/compatibility/auth.mjs`.
- [Provider adapter](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/provider.mjs) — `packages/entryway-service/src/compatibility/provider.mjs`.
- [Recorded freshness risk](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/browser/oauth-lifecycle.spec.mjs) — `tests/browser/oauth-lifecycle.spec.mjs`.
- [OTP and client flow](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/flows/otp-client-oauth.md) — `tests/flows/otp-client-oauth.md`.

### Already present from the spike

Better Auth OTP, provider middleware, CSRF/origin validation and consent rendering exist. Returning consent skip and public-client freshness have known gaps.

### Work to complete

Implement Access-owned account-choice, reauthentication and consent policy using the approved ePDS matrix. Preserve the provider protocol implementation.

### Acceptance criteria

- [ ] New/returning login, absent/handle/DID hints and shared-device account choice satisfy the matrix for public and confidential clients.
- [ ] Fresh authentication cannot be bypassed by stale remembered-account consent; the client DID guard is additional protection, not the server policy.
- [ ] Approved returning clients and eligible trusted signup skip consent only under the agreed conditions; approval never leaks across clients/scopes.
- [ ] On both authorization and account pages, show two remembered accounts with mixed sign-in age and no login hint. Selecting the expired account starts OTP for that account and never opens a password form.
- [ ] Define and test password sign-in/reset routes and the password-change discovery URL on Entryway. Preserve required migration credentials separately; keep the reference PDS unchanged.

### Supporting protocol documentation

- [OAuth specification](https://atproto.com/specs/oauth) — Protocol requirements for client authorization and tokens.

<a id="i09"></a>

## I09 — Expose device, browser-session and grant lifecycle APIs

**Milestone:** M3 · **Owner:** A · **Priority:** P1

**Labels:** `access`, `reuse-extract` · **Blocked by:** I04, I08

### Code focus

- [Indexed membership](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/features/access/storage/oauth-device-accounts.ts) — `packages/entryway-service/src/features/access/storage/oauth-device-accounts.ts`.
- [Provider stores](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/oauth-stores.mjs) — `packages/entryway-service/src/compatibility/oauth-stores.mjs`.
- [Lifecycle scenarios](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/browser/oauth-lifecycle.spec.mjs) — `tests/browser/oauth-lifecycle.spec.mjs`.

### Already present from the spike

DID/device indexes, membership ownership checks and separate session/grant revocation behaviour already exist.

### Work to complete

Expose typed Access queries and commands for the account page. Preserve device/account separation and document each revocation operation.

### Acceptance criteria

- [ ] Account device lookup uses the existing indexed membership path and rejects foreign-DID changes.
- [ ] Ending a browser session, forgetting membership and revoking an application grant have separate commands and observable effects.
- [ ] Refresh revocation and outstanding access-token expiry are tested for the agreed policy, including concurrent/shared-device cases.

### Supporting protocol documentation

- [OAuth specification](https://atproto.com/specs/oauth) — Protocol requirements for client authorization and tokens.

<a id="i10"></a>

## I10 — Compose the styled account page through domain APIs

**Milestone:** M3 · **Owner:** A · **Priority:** P1

**Labels:** `accounts`, `reuse-extract` · **Blocked by:** I04, I09

### Code focus

- [Account page](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-web/src/features/accounts) — `packages/entryway-web/src/features/accounts`.
- [Page shell](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-web/src/features/access) — `packages/entryway-web/src/features/access`.
- [Brand tokens](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-core/src/access/branding) — `packages/entryway-core/src/access/branding`.
- [Account browser cases](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/browser/account-console.spec.mjs) — `tests/browser/account-console.spec.mjs`.

### Already present from the spike

Responsive page rendering, escaping, CSP, trusted-client branding and account controls already exist.

### Work to complete

Separate page/view-model composition from provider table/store mutations. Remove test-only links from product flows and use the agreed account controls.

### Acceptance criteria

- [ ] Settings, account status, devices, browser sessions and application access use owned domain interfaces with authorization and CSRF protection.
- [ ] Trusted branding remains server-selected; untrusted text is escaped and security headers remain effective.
- [ ] Keyboard navigation, focus, narrow screens, errors and recovery pass the documented browser acceptance cases.

<a id="i11"></a>

## I11 — Complete delivery for every supported email operation

**Milestone:** M3 · **Owner:** A · **Priority:** P1

**Labels:** `access`, `implementation` · **Blocked by:** I02, I04

### Code focus

- [Mail service and transport](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/access/mail) — `packages/entryway-service/src/features/access/mail`.
- [Durable outbox](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/features/access/storage/mail-outbox.ts) — `packages/entryway-service/src/features/access/storage/mail-outbox.ts`.
- [Captured-only email paths](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/entryway-extras.mjs) — `packages/entryway-service/src/compatibility/entryway-extras.mjs`.
- [Mailpit helper](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/support/helpers/mailpit.mjs) — `tests/support/helpers/mailpit.mjs`.

### Already present from the spike

Retry, expiry, superseding and SMTP/Mailpit support exist. Some XRPC email paths only store a captured message and report success.

### Work to complete

Route supported OTP, proof and administrative mail through the delivery port. Add explicit production sender/authentication configuration without removing sandbox Mailpit.

### Acceptance criteria

- [ ] Every supported email path is inventoried and reaches the transport with truthful queued/delivered/failure semantics.
- [ ] Retry, superseding, expiration and delivery-failure cases pass using Mailpit; capture projections are not production dependencies.
- [ ] Production configuration and credential handling are documented; real deliverability evidence is identified separately from sandbox acceptance.

<a id="i12"></a>

## I12 — Add a durable PDS registry and placement eligibility

**Milestone:** M4 · **Owner:** B · **Priority:** P1

**Labels:** `pds-fleet`, `implementation` · **Blocked by:** I02, I03

### Code focus

- [Fleet domain](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-core/src/pds-fleet) — `packages/entryway-core/src/pds-fleet`.
- [Fleet adapters](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/pds-fleet) — `packages/entryway-service/src/features/pds-fleet`.
- [Static PDS selection](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/accounts.mjs) — `packages/entryway-service/src/compatibility/accounts.mjs`.
- [Existing placement field](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/features/accounts/storage/account-schema.ts) — `packages/entryway-service/src/features/accounts/storage/account-schema.ts`.

### Already present from the spike

Multiple configured hosts and a per-account PDS ID exist. No durable registry or drain lifecycle exists.

### Work to complete

Add registry reader/transactor and operator commands within these directories. Define registered/enabled/draining/retired states and independent health observations.

### Acceptance criteria

- [ ] Registration validates endpoint, service identity, trust configuration and connectivity before placement is enabled.
- [ ] Placement excludes draining, retired and unhealthy hosts; simple deterministic selection and operator override are sufficient.
- [ ] Historical host references and credentials needed for unfinished operations remain available; removing configuration cannot orphan accounts.

### Supporting protocol documentation

- [Account hosting specification](https://atproto.com/specs/account) — Account status, hosting and migration requirements.

<a id="i13"></a>

## I13 — Generalize resumable transfers and preserve operation history

**Milestone:** M4 · **Owner:** B · **Priority:** P0

**Labels:** `pds-fleet`, `implementation` · **Blocked by:** I05, I06, I12

### Code focus

- [Internal transfer algorithm](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/account-migration.mjs) — `packages/entryway-service/src/compatibility/account-migration.mjs`.
- [Versioned journal](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/features/pds-fleet/storage/migration-workflow.ts) — `packages/entryway-service/src/features/pds-fleet/storage/migration-workflow.ts`.
- [Target verification](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/features/pds-fleet/adapters/pds-http-adapter.ts) — `packages/entryway-service/src/features/pds-fleet/adapters/pds-http-adapter.ts`.
- [Response-loss cases](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/contracts/migration.test.mjs) — `tests/contracts/migration.test.mjs`.

### Already present from the spike

Internal transfer, snapshots, compare-and-swap transitions and checkpoints exist. The external journal has lifetime DID uniqueness; target verification rejects zero records.

### Work to complete

Apply the same transfer safety rules behind fleet/identity ports. Preserve repeated operation history and correct empty-repository handling. Define prior-host reuse explicitly.

### Acceptance criteria

- [ ] Multiple completed transfers per DID are retained while only one active transfer is permitted.
- [ ] Empty and populated repositories preserve data; response loss and restart cases reconcile without duplicate identity changes.
- [ ] Moving back to a previous host follows approved retained-source rules; placement commits only after required remote observations.

### Supporting protocol documentation

- [Account migration guide](https://atproto.com/guides/account-migration) — Transfer steps and existing tools; these detailed mechanisms are guidance and may evolve.
- [Repository specification](https://atproto.com/specs/repository) — Signed data and repository commits.

<a id="i14"></a>

## I14 — Implement drain and guarded PDS retirement

**Milestone:** M4 · **Owner:** B · **Priority:** P1

**Labels:** `pds-fleet`, `implementation` · **Blocked by:** I12, I13

### Code focus

- [Fleet services](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/pds-fleet) — `packages/entryway-service/src/features/pds-fleet`.
- [Transfer coordination](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/workflows/migration) — `packages/entryway-service/src/workflows/migration`.
- [Existing recovery flow](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/flows/resilience.md) — `tests/flows/resilience.md`.

### Already present from the spike

Per-account transfer is reusable. Fleet-wide drain scheduling, status and retirement guards are new work.

### Work to complete

Add operator-driven drain and retirement commands, using durable transfer operations. Keep failed-host recovery distinct from a planned readable-source drain.

### Acceptance criteria

- [ ] Starting drain stops new placements and creates idempotent per-account transfer work with visible progress.
- [ ] Retirement is rejected while placements, active operations or retention obligations remain.
- [ ] Interrupted drain resumes; cancellation has explicit rules; no unrelated host or account is changed.

### Supporting protocol documentation

- [Account hosting specification](https://atproto.com/specs/account) — Account status, hosting and migration requirements.
- [Account migration guide](https://atproto.com/guides/account-migration) — Transfer steps and existing tools; these detailed mechanisms are guidance and may evolve.

<a id="i15"></a>

## I15 — Prove outward migration and custody release

**Milestone:** M4 · **Owner:** B; A reviews credentials · **Priority:** P0

**Labels:** `identity`, `acceptance` · **Blocked by:** I03, I05, I07, I13

### Code focus

- [PLC signature methods](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/entryway-extras.mjs) — `packages/entryway-service/src/compatibility/entryway-extras.mjs`.
- [Public identity routes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/xrpc.mjs) — `packages/entryway-service/src/compatibility/xrpc.mjs`.
- [Custody rules](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-core/src/identity/custody) — `packages/entryway-core/src/identity/custody`.
- [Migration acceptance flows](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/tests/flows) — `tests/flows`.

### Already present from the spike

PLC request/sign/submit paths and custody primitives exist. Generic tool-driven departure has not been established.

### Work to complete

Implement any missing Entryway-side departure behaviour and add an unmodified-tool acceptance flow to an independent destination PDS.

### Acceptance criteria

- [ ] The user can leave using public credentials/endpoints without operator SQL or patched tools.
- [ ] DID and data survive, destination access works, and the recorded custody change matches the approved recovery policy.
- [ ] Old credentials and retained source data follow explicit post-move rules; retries and denied authorization are covered.
- [ ] Exercise the I03 recovery procedure with the old Entryway unavailable and with assistance denied, using independently held authority and available data. Verify DID control and restored content; document any missing data and unsupported account conditions.

### Supporting protocol documentation

- [Account migration guide](https://atproto.com/guides/account-migration) — Transfer steps and existing tools; these detailed mechanisms are guidance and may evolve.
- [Account recovery guide](https://atproto.com/guides/account-recovery) — Rotation keys and recovery when a host is unavailable.

<a id="i16"></a>

## I16 — Close the complete XRPC and OAuth contract matrix

**Milestone:** M5 · **Owner:** A; B owns identity/fleet rows · **Priority:** P0

**Labels:** `integration`, `implementation` · **Blocked by:** I02, I06, I08, I13

### Code focus

- [Current routes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/xrpc.mjs) — `packages/entryway-service/src/compatibility/xrpc.mjs`.
- [OAuth integration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/provider.mjs) — `packages/entryway-service/src/compatibility/provider.mjs`.
- [Credential checks](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/contracts/xrpc-security.test.mjs) — `tests/contracts/xrpc-security.test.mjs`.
- [Service authentication cases](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/contracts/service-auth.test.mjs) — `tests/contracts/service-auth.test.mjs`.
- [Integrated contracts](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/contracts/contracts.test.mjs) — `tests/contracts/contracts.test.mjs`.

### Already present from the spike

Many handlers and security cases exist, but generic Express body checks and an empty unsupported list do not establish protocol compliance.

### Work to complete

Start the inventory in I01 under M1. Complete each row as the related implementation issue is accepted; finish the full matrix before M5 is accepted. Add lexicon-aware validation and thin adapters with reference PDS behaviour, including callbacks.

### Acceptance criteria

- [ ] Each applicable row records host, accepted credentials, schema, HTTP/error contract and side effects with passing evidence.
- [ ] Wrong audience/method, expired or replayed proof, invalid input, unauthorized scope and lifecycle states are rejected correctly.
- [ ] Public/confidential clients pass discovery, PAR, PKCE, DPoP, refresh and revocation integration; the reference PDS is unchanged.
- [ ] Record direct Entryway calls and PDS-forwarded calls separately for every method, including accepted bearer/service credentials and DPoP restrictions. Test the supported path and rejected combinations against the pinned PDS.

### Supporting protocol documentation

- [XRPC specification](https://atproto.com/specs/xrpc) — HTTP methods, errors and service authentication.
- [OAuth specification](https://atproto.com/specs/oauth) — Protocol requirements for client authorization and tokens.
- [OAuth client implementation guide](https://docs.bsky.app/docs/advanced-guides/oauth-client) — Independent client discovery, authorization and identity checks.

<a id="i17"></a>

## I17 — Exercise backup, restore and signing-key operations

**Milestone:** M5 · **Owner:** B · **Priority:** P0

**Labels:** `identity`, `operations` · **Blocked by:** I05, I13, I14

### Code focus

- [Signer adapters](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/identity/signing) — `packages/entryway-service/src/features/identity/signing`.
- [Schema migration support](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/infra/storage) — `packages/entryway-service/src/infra/storage`.
- [Durable transfer state](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/pds-fleet/storage) — `packages/entryway-service/src/features/pds-fleet/storage`.
- [Restart controller](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/support/resilience.mjs) — `tests/support/resilience.mjs`.

### Already present from the spike

SQLite migrations, journals, snapshots and signer ports exist. A complete supported backup/key lifecycle remains to be delivered.

### Work to complete

Define the consistent backup set and restore procedure, including PDS data, snapshot payloads and protected key dependencies. Exercise approved rotation and recovery operations.

### Acceptance criteria

- [ ] A restored deployment recovers account bindings, placement, protocol state and resumable operations to the documented recovery point.
- [ ] Missing or mismatched state fails safely; restore does not invent authority or expose private keys in reports.
- [ ] Supported key rotation/recovery and deployment rollback are rehearsed, with outstanding-token behaviour and operator steps documented.

### Supporting protocol documentation

- [Account recovery guide](https://atproto.com/guides/account-recovery) — Rotation keys and recovery when a host is unavailable.
- [Repository specification](https://atproto.com/specs/repository) — Signed data and repository commits.

<a id="i18"></a>

## I18 — Complete readiness, safe diagnostics and abuse controls

**Milestone:** M5 · **Owner:** A; B owns transfer diagnostics · **Priority:** P1

**Labels:** `integration`, `operations` · **Blocked by:** I08, I11, I13, I16

### Code focus

- [Readiness and reconciliation](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/compatibility/index.mjs) — `packages/entryway-service/src/compatibility/index.mjs`.
- [Safe events](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/packages/entryway-service/src/infra/logging/request-event.ts) — `packages/entryway-service/src/infra/logging/request-event.ts`.
- [Redaction checks](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/contracts/log-redaction.test.mjs) — `tests/contracts/log-redaction.test.mjs`.
- [Outage evidence](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/support/resilience.mjs) — `tests/support/resilience.mjs`.

### Already present from the spike

Request IDs, filtered error events, readiness, rate-limit primitives and outage tests exist.

### Work to complete

Expose actionable operation status and readiness. Review delivery/reconciliation failures and authentication abuse controls for the supported single-process deployment.

### Acceptance criteria

- [ ] Readiness and operation status distinguish unavailable dependencies, unfinished transfers and actionable recovery states.
- [ ] OTP and other sensitive actions have documented, exercised rate/attempt limits and safe error handling.
- [ ] Current outage scenarios pass; logs/reports contain no credentials, OTPs, private keys or repository bodies; capacity limits are stated without unmeasured claims.
- [ ] With Entryway stopped, measure which PDS operations still work with a valid access token and which require Entryway. Exercise token expiry, failed login/refresh and recovery after restart; present useful errors without losing account state.

<a id="i19"></a>

## I19 — Review security and permission checks and the account experience

**Milestone:** M6 · **Owner:** A; independent review, B joins custody review · **Priority:** P0

**Labels:** `integration`, `acceptance` · **Blocked by:** I10, I11, I15, I16, I17, I18, I22

### Code focus

- [Design responsibilities](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md) — `docs/architecture.md`.
- [Custody rules](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md) — `docs/data-custody.md`.
- [User journeys](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/tests/browser) — `tests/browser`.
- [Security and protocol cases](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/tests/contracts) — `tests/contracts`.

### Already present from the spike

Existing browser/security scenarios and the documented reuse findings provide the review baseline.

### Work to complete

Begin review as the implementation issues listed above become ready. Resolve blocking findings in I19 before I20 records release acceptance under M6. Use independent reviewers/agents with explicit domain and changed-file scope; humans decide policy.

### Acceptance criteria

- [ ] Review covers account binding, consent/freshness, service authentication, identity signing, migration and retirement permission checks.
- [ ] Keyboard/narrow-screen/error journeys are reviewed alongside implementation and current acceptance evidence.
- [ ] Every finding has severity, owner and disposition; mandatory security, protocol or parity blockers are resolved before acceptance.
- [ ] Confirm removal of the old PDS route overrides, HTML rewriting, shared-cookie workarounds and remote authentication bridge. Review every remaining private provider dependency against the decision recorded in I02.

### Supporting protocol documentation

- [OAuth specification](https://atproto.com/specs/oauth) — Protocol requirements for client authorization and tokens.
- [XRPC specification](https://atproto.com/specs/xrpc) — HTTP methods, errors and service authentication.
- [Account recovery guide](https://atproto.com/guides/account-recovery) — Rotation keys and recovery when a host is unavailable.

<a id="i20"></a>

## I20 — Record release-candidate acceptance across all milestones

**Milestone:** M6 · **Owner:** B; A owns parity evidence · **Priority:** P0

**Labels:** `integration`, `acceptance` · **Blocked by:** I07, I09, I14, I15, I16, I17, I18, I19, I22

### Code focus

- [Fresh local orchestration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/tests/local.sh) — `tests/local.sh`.
- [Acceptance matrices](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/tests/plans) — `tests/plans`.
- [Defined flows](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/tests/flows) — `tests/flows`.
- [Evidence rules](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/testing.md) — `docs/testing.md`.

### Already present from the spike

Repeatable sandbox orchestration, structured flows, JUnit/browser reports and resilience checks are present.

### Work to complete

Execute the full current matrices for the selected release revision. Add standard-tool gates to the integrated run rather than counting a transfer using the private test service as equivalent.

### Acceptance criteria

- [ ] Fresh isolated execution records revision, pinned dependencies and all required cases, including independent tool migration and client access.
- [ ] Every milestone criterion has evidence; no required failure is hidden by skips or a historical pass.
- [ ] The two developers agree the release candidate is accepted or record the precise blockers and revised forecast.
- [ ] Include I22 deployment transition and rollback evidence, the I24 email-account cases and I15 recovery without Entryway assistance in release acceptance.

### Supporting protocol documentation

- [Account hosting specification](https://atproto.com/specs/account) — Account status, hosting and migration requirements.
- [Account migration guide](https://atproto.com/guides/account-migration) — Transfer steps and existing tools; these detailed mechanisms are guidance and may evolve.
- [OAuth specification](https://atproto.com/specs/oauth) — Protocol requirements for client authorization and tokens.

<a id="i21"></a>

## I21 — Publish operator guidance and record the release decision

**Milestone:** M6 · **Owner:** A; B owns custody and fleet procedures · **Priority:** P1

**Labels:** `integration`, `operations` · **Blocked by:** I19, I20

### Code focus

- [Project documentation](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/docs) — `docs`.
- [Current local guide](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/testing.md) — `docs/testing.md`.
- [Milestone criteria](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/delivery-plan.md) — `docs/delivery-plan.md`.
- [Engineering rules](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/AGENTS.md) — `AGENTS.md`.

### Already present from the spike

Architecture, custody, testing, reuse assessment and coding guidance exist. Production operator procedures still need completion.

### Work to complete

Complete deployment, PDS registration/drain, restore, key/recovery and incident procedures. Map planning keys to actual Linear issues and attach final evidence.

### Acceptance criteria

- [ ] An operator can follow the procedures without undocumented commands or direct database repair.
- [ ] Supported versions, configuration, ownership, limitations and escalation paths are recorded.
- [ ] Both developers approve the release decision; Linear milestone status reflects actual acceptance, not issue count alone.
- [ ] Document the I22 transition, supported old URLs, required sign-in, rollback limits and the recovery conditions agreed in I03.

<a id="i22"></a>

## I22 — Move an existing ePDS deployment to Entryway

**Milestone:** M5 · **Owner:** A; B owns custody and PDS configuration · **Priority:** P0

**Labels:** `integration`, `implementation` · **Blocked by:** I04, I05, I08, I11, I16, I17

### Code focus

- [packages/entryway-service/src/compatibility](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/compatibility).
- [packages/entryway-service/src/features/accounts/storage](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/accounts/storage).
- [packages/entryway-service/src/features/identity/signing](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/identity/signing).
- [tests/atmosphere](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/tests/atmosphere).
- [tests/flows](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/tests/flows).
- [docs](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/docs).

### Already present from the spike

Account storage, signing adapters, PDS configuration and the local sandbox are present. No production ePDS data importer or complete deployment-transition rehearsal is established.

### Work to complete

Add an explicit import and transition procedure for an existing ePDS deployment whose repositories remain on the same host. Define source versions and data mapping before implementation. Rehearse with generated accounts in AiaB; do not use production secrets or alter the reference PDS.

### Acceptance criteria

- [ ] Inventory and map account/DID bindings, verified email state, recovery settings, handles and applicable account settings. Report conflicts before changing state; repeated execution must not duplicate accounts.
- [ ] Keep DIDs, repositories and blobs intact. Document key custody before and after transition; protect private material and preserve recovery authority.
- [ ] Switch to stock PDS Entryway configuration and verify OAuth discovery. Record treatment of existing tokens, grants and browser sessions; required OTP sign-in and consent work in an independent client.
- [ ] Exercise cached authorization URLs, old account links and outstanding email links. Define a bounded redirect period or safe restart instructions; expired links cannot bypass verification. Check cookie scope, CSRF and security headers.
- [ ] Rehearse interruption, rollback and forward recovery. State when rollback is no longer safe after identity or data changes. Preserve evidence without secrets and require operator approval before a real deployment.

### Requirement references

[TECH-565](https://linear.app/hypercerts/issue/TECH-565), its [design evaluation](https://gist.github.com/Ashex/1ca938a16ee2bbc9d856f9b3ae3c1b3f), and [TECH-534](https://linear.app/hypercerts/issue/TECH-534).

<a id="i23"></a>

## I23 — Decide operator ownership and the relationship to email discovery

**Milestone:** M1 · **Owner:** Both · **Priority:** P0

**Labels:** `integration`, `investigation` · **Blocked by:** I01

### Code focus

- [docs/architecture.md](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md).
- [docs/data-custody.md](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md).
- [packages/entryway-core/src/pds-fleet](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-core/src/pds-fleet).

### Already present from the spike

The spike supports multiple configured PDS hosts sharing one Entryway. Independent authentication operators and federated email discovery are not implemented.

### Work to complete

Record an architecture decision comparing the agreed mini Entryway with the goals in TECH-547. Retain the chosen mini Entryway scope unless an explicit product decision changes it. Identify who can control authentication, keys, host registration and departure.

### Acceptance criteria

- [ ] State which TECH-547 goals are met, deferred or excluded. Multiple PDS hosts must not be described as independent authentication providers.
- [ ] Define the trust required of each PDS operator and whether independently operated Entryways are supported deployment units. Describe the shared Entryway failure impact and reference I03/I15 for independent exit.
- [ ] Record whether a separate discovery router is outside this delivery. If deferred, preserve its requirements for optional participation, authenticated mapping updates, retries, stale/deleted mappings, privacy and external-account routing in follow-up scope; do not silently add them to the fleet registry.

### Requirement references

[TECH-547 and its discussion](https://linear.app/hypercerts/issue/TECH-547), [TECH-565](https://linear.app/hypercerts/issue/TECH-565).

<a id="i24"></a>

## I24 — Decide how email identities relate to multiple accounts

**Milestone:** M1 · **Owner:** A; B reviews migration cases · **Priority:** P0

**Labels:** `integration`, `investigation` · **Blocked by:** I01

### Code focus

- [packages/entryway-core/src/accounts](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-core/src/accounts).
- [packages/entryway-service/src/features/accounts/storage](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/accounts/storage).
- [packages/entryway-service/src/features/access/storage](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-service/src/features/access/storage).
- [packages/entryway-web/src/features/accounts](https://github.com/hypercerts-org/hypercerts-entryway/tree/main/packages/entryway-web/src/features/accounts).
- [docs/data-custody.md](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md).

### Already present from the spike

The current schema has unique email claims and a unique Better Auth user binding per DID. Several remembered accounts on one device are supported; several DIDs for one email are not established.

### Work to complete

Decide whether one verified email can access several independent DIDs within this Entryway and how an incoming account with an existing email is handled. Distinguish local account binding from external email discovery. Record the decision before accepting I02/I04.

### Acceptance criteria

- [ ] Approved examples cover zero, one and multiple candidate accounts, duplicate-email incoming migration, email change, account deletion and account selection.
- [ ] An email match never merges DIDs or proves control of an incoming DID. Account-specific authorization remains explicit after email verification.
- [ ] Specify what may be disclosed before email verification and how repeated requests are prevented from revealing which emails have accounts. Describe safe errors and recovery for conflicts.
- [ ] If multiple DIDs are supported, define the required schema migration and selection rules in I04/I08. If excluded, define an actionable conflict path that preserves independent migration and user data; both developers approve it.

### Requirement references

[TECH-547](https://linear.app/hypercerts/issue/TECH-547), [router account-selection behaviour](https://github.com/GainForest/ePDS-router).

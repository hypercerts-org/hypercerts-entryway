# Reuse assessment

This document records what Entryway reuses from upstream libraries, reference designs, and third-party test harnesses, alongside open integration work and source provenance. Current module locations and owners are tracked in [source-map.json](source-map.json) and [source-ownership.json](source-ownership.json).

## Preserve the useful boundaries

Maintain the following architectural boundaries as Entryway evolves:

- Keep the upstream OAuth provider and Better Auth's supported browser-proof API without turning Better Auth into the ATProto identity model.
- Keep DID identity, indexed device membership, and transactional provider stores behind the [database boundary](database.md). Retain shared primary-email claims for existing associations and authorized migration or import, while rejecting another DID's primary claim on ordinary changes, recovery, and administrator repair. Keep Better Auth email unique, each DID bound at most once, and authority changes atomic.
- Keep SMTP mail transport separate from templates, durable outbox persistence, and retry policy.
- Keep feature-owned orchestration, server-selected branding, HTML escaping, and Content Security Policy (CSP).
- Retain browser, lifecycle, and failure scenarios as regression checks while clearly distinguishing synthetic migration from public-protocol compliance.

The database adapters, shared operation ownership, and bounded deployment lifecycle are implemented; see [Database configuration and contracts](database.md), [Shared account operation ownership and recovery](shared-operations.md), and [Deployment lifecycle](deployment-profiles.md).

## Remaining integration work

Browser access resolves exclusively through established Better Auth user-ID-to-DID bindings (`account_bindings`), with post-OTP account selection when multiple bindings exist. Startup and login never infer bindings from email matches, and joining-PDS association import binds confirmed emails by default (see [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds)). For full binding, shared-email, and chooser rules, see [Account identity and ownership](data-custody.md#account-identity-and-ownership).

Current gaps across authentication, typing, and migration:

- **TypeScript coverage.** Preserved `.mjs` files remain outside strict TypeScript checks.
- **OAuth freshness and ePDS parity.** Remembered OAuth device authentication requires email OTP after seven days and preserves the selected account and `login_hint` across flow restarts; configured local public and confidential client flows verify hint, freshness, and consent behavior. Full ePDS production consent and freshness parity remains open.
- **Email and migration parity.** Managed account moves now record repeatable transfer history and support retained-host return. Production email delivery across the XRPC surface, independent public-protocol migration qualification, valid empty-repository coverage, and stock create-then-deactivate PLC ordering remain open. For moderation, credential-lifetime, and production qualification limits, see [Known limits](implementation-assessment.md#known-limits).

## Investigate before committing contracts

Verify the following open risk areas before finalizing production contracts:

1. **Public migration compliance.** Private fixture operations do not establish support for standard public endpoints and credentials. No specific tool or version is mandatory; record versions only for reproducibility. Standard PLC authorization permits different source and destination emails, while destination email proof separately establishes login binding.
2. **Custody implementation.** Complete operational key procedures for the approved key roles and departure rules in [Custody boundaries](data-custody.md#custody-boundaries). Fixed fixture layouts neither require three rotation keys nor make an adopted PDS's repository key a recovery key. Whole-PDS joining imports established DID-to-email associations and preserves valid existing PLC rotation authority.
3. **Fresh login.** The lifecycle test records public-client `prompt=login` and requested-identity behavior as an open risk; a client-side DID guard does not establish server-side ePDS parity.
4. **PDS protocol integration.** Use the reference PDS implementation and its tests as the contract source, closing integration gaps in Entryway without modifying the PDS.
5. **Email coverage.** Delivering login OTP through SMTP does not confirm that every XRPC email challenge uses the same transport path.

## Incoming public mechanism provenance

For maintainers evaluating incoming migration, the reference PDS implementation, as read at 0.6.0, exposes DID-keyed repository-key reservation—unauthenticated by default, verifying a service-auth bearer token when sent and refusing calls without one only when `PDS_ENTRYWAY_REQUIRE_SERVICE_AUTH` is set—and forwards account activation to Entryway when configured. Its repository export captures a root before paging blocks, import applies a verified diff, and missing-blob pagination operates on a mutable set. These mechanics do not provide source finality or a destination write barrier.

The managed standalone source image is separately pinned to PDS 0.5.34; inspect its version-specific behavior rather than assuming full equivalence with the recorded release. The synthetic migration fixture and repository inventory comparison are reuse candidates, not public end-to-end qualification or proof of a historical source signature.

The committed contract test (`tests/contracts/incoming-public-mechanisms.test.mjs`) verifies, within explicit byte and phase budgets, a real stock source CAR verification, a nonempty snapshot, two export requests started before a write is dispatched (request ordering only, not server-side overlap), an Entryway-hosted inactive destination accepting a streamed import, and sequential same-DID reservation with placement isolation. Those checks do not establish source finality, blob pagination stability, or an activation barrier.

The mounted incoming routes reuse existing components—arrival preparation, admission, tracked credentials, guarded activation, challenge budgets, and invitation policy—without adding dependencies or service ports. Public journey qualification remains separate; see [Incoming migration protocol flow](incoming-migration.md#protocol-flow) and [Mounted surfaces and pending guard](incoming-migration.md#mounted-surfaces-and-pending-guard).

### Incoming client compatibility

Qualification uses this repository's public-endpoint client against an independent stock source PDS. The PDS MOOver fork serves as optional corroboration, and patched `goat` serves as a test harness outside acceptance. No unmodified existing third-party tool has been shown to complete the Entryway incoming flow.

### goat test client provenance

The `incoming-goat-journey` live test builds the public `goat` CLI as a test-only third-party client stack. It is not shipped or reused in `src/`. `goat`'s CLI and session handling and `indigo`'s XRPC and auth client are independent upstream code; the patch implementing the Entryway migration flow is authored in this repository against Entryway's contract.

- **Upstream.** [bluesky-social/goat](https://github.com/bluesky-social/goat), tag `v0.2.9`, commit `f6a214a184a206241ace7adbb88b43c620e4ff61`, licensed MIT or Apache-2.0.
- **Build handling.** `tests/support/goat/Dockerfile` fetches that commit, verifies it, applies `tests/support/goat/entryway-incoming.patch`, and runs `go build` in the `golang:1.27.3-alpine` base image. Dependencies resolve from `goat`'s `go.sum` (`indigo` `a41b056300f5`). The upstream tree is not vendored.
- **Patch scope.** Adds `account migrate --arrival-code`, `--handoff`, `--destination-endpoint`, `--skip-preferences`, and the test-only `--pause-after-import` in a new `account_migrate_entryway.go`, and makes `--new-password` optional in `account_migrate.go` (rejecting `--new-password` with an arrival code and rejecting the new flags without one). The Entryway path requires a complete handoff, signs exactly its fields, submits the operation, creates the account with the arrival-code header and no password, exports the repository and lists blobs before identity cutover, transfers data to the destination with the tracked credential (refreshing at Entryway and fetching blobs from the source's public endpoints), skips stock recommended-credentials cutover, activates through the destination, confirms activation, and deactivates the source. Blob failures are fatal. The Docker build verifies that `goat account migrate --handoff` without `--arrival-code` fails with `--handoff requires --arrival-code`.
- **Status.** Test harness only; unmodified `goat` does not support the Entryway incoming surface.

### PDS MOOver test client provenance

The `incoming-moover-journey` live test builds the PDS MOOver web UI as a test-only third-party client. It is not shipped or reused in `src/`, and none of its source tree is vendored or locally patched.

- **Upstream and fork.** Upstream is [pds.dad/pds-moover](https://tangled.org/pds.dad/pds-moover). The pinned build comes from the fork [kandake.africa/pds-moover](https://tangled.org/kandake.africa/pds-moover), branch `feat/entryway-incoming-migration`, commit `25a54a75c1347728ff0a8b122aeadad1d6902bb4`, carrying this project's unmerged Entryway-mode commits. License: MIT (the upstream `LICENSE.md` file, named with a leading space, adds a request that members of `@witchcraft.systems` display a cow in a witch's hat in the UI they create).
- **Build handling.** `tests/support/pds-moover/Dockerfile` fetches and verifies that commit and builds its web UI unmodified with `pnpm` (mirroring upstream `Dockerfiles/web-ui.Dockerfile` on `node:24-bookworm-slim`), resolving dependencies from its `pnpm-lock.yaml`. `PUBLIC_APP_URL` and `ORIGIN` point to the sandbox route.
- **Status.** Test harness only; Entryway mode is not yet in the upstream default branch.

### Outward preflight fork pin

The outward no-move preflight (see [Outward no-move preflight](testing.md#outward-no-move-preflight)) uses a separate pin of the same PDS MOOver fork as a test-only client and ships none of its code.

- **Pin.** Commit `6272819b01f64516d4eded9dbe6cfeda69bb1171` on the fork's `tech-690/plc-config-only` branch (`forkRevision` in `tests/support/outgoing-moover-gate.mjs`), built two commits ahead of upstream `3a99cb8b6f7b5ab2bc149b1307392d4077401b09` (`forkUpstreamBase`, commit by Bailey Townsend, "attempt at better checks for spaces"). Commit `95e941b` makes the PLC directory origin configurable (`PUBLIC_PLC_DIRECTORY_URL`, default `plc.directory`), and commit `6272819` makes the OAuth handle resolver origin configurable (`PUBLIC_HANDLE_RESOLVER_URL`, default Cloudflare DoH). Neither commit is merged upstream. License: MIT (same as the PDS MOOver fork).
- **Build handling.** Uses `tests/support/pds-moover/Dockerfile` with `MOOVER_COMMIT` set by the preparation script, which fetches and verifies the commit and stamps the image with the pin and Dockerfile digest. The launcher compares both labels and the recorded image ID without using a sibling checkout. Checks never refresh the pin from upstream; updating it requires re-deriving the surface table and reviewing the change.
- **Surface map.** Request and UI endpoints are cataloged in `forkSurface` inside `tests/support/outgoing-moover-fork-surface.mjs`, citing exact fork, PDS, or OAuth package file and line numbers. A native test pins its `forkRevision` to the gate's pin, and departure items requiring re-derivation are listed under `a2Risks`.
- **Status.** Test harness only; exercises sign-in, wizard staging, and Spaces probes on the managed platform, as recorded on 0.6.0, without running a move step.

### Client-managed migration design reference

Entryway follows a client-managed incoming migration responsibility split: the client transfers and checks its chosen records and blobs and chooses when to request activation, while Entryway verifies authorization, identity, binding, backend state, and durable ownership rather than certifying a final source head or complete inventory. Concurrent or later source writes and missing blobs may not transfer. For protocol gates and open runtime qualification, see [Repository and blob transfer](incoming-migration.md#repository-and-blob-transfer) and [Known defects and limitations](incoming-migration.md#known-defects-and-limitations).

This responsibility model draws on revision `d95d4993bba24fbf18d7851c24b3466258ae6e63` of [atproto-crates](https://tangled.org/ngerakines.me/atproto-crates):

- In `crates/atproto-entryway`, `lifecycle.rs:204–289` performs identity preflight without inventory certification, and `ops/migrate_in` provisions a deactivated account without PLC publication so the client updates PLC after transfer. Entryway does **not** adopt that deferred sequencing on unmodified stock PDS backends, which require early cutover, create-active then pause, and matching recovery guards (staged deferred cutover requires the `#5831` staged profile).
- The Rust wizard's approximate count and revision checks and lost-blob acknowledgement stay client behavior outside the Entryway activation gate, and `portal_migrate:6487–6507` places source deactivation after destination activation. Entryway adopts client responsibility and post-activation source deactivation, without adopting a lost-blob waiver, autoactivation timer, custom session-revocation endpoint, or forwarding proxy.
- The earlier `02421130930198fcc0c2636bcffd531c748ef9cf` revision was reviewed for custody only (`crates/atproto-entryway/src/server/accounts.rs:95–100` rejected incoming migration). No Rust runtime code is imported; stock-PDS credential lifecycle and public journey qualification remain open, including the access-JWT revocation gap.

## Custody design reference

Entryway's PLC key custody model follows [Rust Entryway in atproto-crates](https://tangled.org/ngerakines.me/atproto-crates) at revision `02421130930198fcc0c2636bcffd531c748ef9cf`. Its `genesis.rs` orders rotation keys as optional user key, operator offline key, and hot Entryway key, keeping the PDS repository key separate under `verificationMethods.atproto`. This is design provenance only, not imported runtime code or adoption of unrelated Rust extensions. Operational key provisioning and recovery procedures remain separate work.

### Spaces custody and migration design reference

Entryway's Spaces `#atproto_kem` custody and backfill design also references [atproto-crates](https://tangled.org/ngerakines.me/atproto-crates) at revision `19b34ef1` alongside the recorded stock `@atproto/pds` 0.7.1 Spaces contract (`com.atproto.server.reserveKemKey`, `internal.pds.prepareSpacesMigration`, `internal.pds.completeSpacesMigration`, `_health.spacesMigration`, and the `ACCESS_FULL` and `com.atproto.takendown` Space routes).

This is design provenance only; no Rust runtime code is imported. Where design choices diverge, Entryway follows stock `@atproto/pds` 0.7.1 rather than Rust `atproto-crates`: it adopts stock `ACCESS_FULL` Spaces access parity (rejecting app passwords with HTTP `400 InvalidToken`), uses unmodified stock PDS hooks, persists multi-node PLC pacing and global backoff in the authority database, and enables KEM backfill by default (`SPACES_MIGRATION_PUBLISH_ENABLED=true`).

## Operator onboarding reference

Operator onboarding adapts section 4 of `docs/deploy-entryway.md` from the same `atproto-crates` revision (`keys show`, apply PDS settings and restart, then `pds add` and `pds check`). Its check verifies the `describeServer` DID, protected-resource `authorization_servers` against the Entryway issuer, and the PDS admin password. Its [callback check](https://tangled.org/ngerakines.me/atproto-crates/blob/02421130930198fcc0c2636bcffd531c748ef9cf/crates/atproto-entryway/src/pds/check.rs#L129) performs an Entryway-to-PDS `GET com.atproto.admin.getAccountInfos` using the PDS admin password rather than testing a PDS-to-Entryway credential. Because Rust's `registry::add` stores records before running live checks, it does not enforce Entryway's [configuration-before-association gate](architecture.md#operator-onboarding).

In stock `@atproto/pds` 0.6.0, `dist/context.js` constructs `entrywayAdminClient` for `PDS_ENTRYWAY_URL` using Basic `admin` auth from `PDS_ENTRYWAY_ADMIN_TOKEN` (falling back to the PDS admin password), but no shipped handler invokes that client. Stock `getAccountInfos` reads local PDS state, and other Entryway calls use `entrywayClient` with caller credentials, per-account service auth, or no credentials. Consequently, stock endpoints provide no observed inbound proof for the host, revision, and credential before association. Entryway therefore uses the authenticated Entryway-to-stock-PDS admin read—bound to the exact host, revision, and outbound credential—as its callback check. Operator attestation confirms configuration only; neither attestation nor an operator-sent request proves the PDS sent the inbound credential.

Entryway reuses this onboarding sequence without adopting Rust-only peer-secret files, private adoption APIs, or session-cutoff extensions unsupported by stock PDS. Unlike section 9 of the Rust guide, pre-configuration staging in Entryway always remains disabled and unassociated. The operator workflow, registry, and runbooks are implemented; whole-PDS conversion qualification remains open. Separate organizations run isolated Entryways without shared login, custody, or an inter-Entryway discovery router, while retaining standard ATProto discovery and public migration compatibility.

## Reserved handles

The administrator-managed reserved handle labels (the `reservedHandles` runtime setting) intentionally overlap in purpose with the upstream lexicon `com.atproto.temp.addReservedHandle`, which adds one handle. Entryway instead keeps a list of labels applied under every hosted domain before it assigns a handle to any host. The installed reference PDS ships the schema but registers no handler for the method, so Entryway neither calls nor replaces it.

## Source provenance

The implementation began from the Entryway `next-spike` application and operational tooling. Current module locations, imported file mappings, and feature ownership are maintained in [source-map.json](source-map.json) and [source-ownership.json](source-ownership.json); repeatable checks and requirements are documented in [acceptance plans](../tests/plans/README.md).

The sibling ePDS test harness served as a reference for orchestration and isolation rather than proof that all ePDS scenarios pass; its session-reuse suite had an incomplete baseline. Use current sandbox runs rather than pre-import reports for verification, and never import captured credentials or old runtime state.

## Import lineage

The repository import combined the `next-spike` main and interop application with later operational tooling from its verification snapshot. The spike parent commit was `f7d3572499efc759f0329330a63010464189ba01`, plus uncommitted working changes, so that commit alone is not the complete imported tree. The later operational snapshot supplied test tooling without replacing the newer hosted-handle pre-publication guard, which was retained along with its account, PDS, and service-auth regression tests.

Every sandbox PDS runs the one unmodified stock image recorded in `tests/atmosphere/pds-release.json` (`@atproto/pds` 0.7.1) with no fork or upstream patch. The pinned release changes only when a maintainer bumps the record; drift across `pds-release.json`, `package.json`, the pulled images and running containers fails tests and launcher runs; preparation replaces the image in Atmosphere in a Box's own `compose/pds.yaml` with the recorded one (see [Testing Entryway](testing.md)).

Operational probes enforce consumer-owned guards, locks, and cleanup. Local synthetic checks do not qualify production disaster recovery, zero-downtime upgrades, or external mail providers.

### Certified sign-in assets

Entryway uses the Certified brandmark and monochrome wordmark copied unchanged from ePDS auth-service public assets at revision `e84da4d5e2d0c1950e14a4e362734ee28b2faab7` (`packages/auth-service/public/certified-brandmark.svg` and `packages/auth-service/public/certified-text-monochrome.svg`) into `src/ui/assets`. They are used under the ePDS MIT license, reproduced alongside the assets. Packaging these assets locally does not alter trusted-client branding policy.

The sign-in shell follows the same source: the layout and class names of `packages/auth-service/src/routes/login-page.ts` and `choose-handle.ts`, the address masking rule of `packages/auth-service/src/lib/mask-email.ts`, and the code-mail layout of `packages/auth-service/src/email/templates.ts` (code alone near the top, expiry and "If you didn't request this" after it, a client's name as sender only with its own template). The consent page's permission rows, wording and levels (`permissions.ts`) and its naming of applications (`client-name.ts`), both in `src/features/oauth-authorization`, are ported from `packages/oauth/oauth-provider-ui` of [bluesky-social/atproto](https://github.com/bluesky-social/atproto) at commit `fec4a5d4f60410f4b753ae7cd4692db1239c1056`, licensed MIT or Apache-2.0. Nothing is imported from ePDS at build time; each is re-implemented in `src/ui`, `src/mail` and `src/features/oauth-authorization`.

### Hypercerts console assets

`src/ui/assets/hypercerts` holds the horizontal lockup pair, the favicon pair, Instrument Serif and Hanken Grotesk, copied unchanged (renamed only) from [`hypercerts-design`](https://github.com/hypercerts-org/hypercerts-design) at revision `9c6bf8b65ba129cde71145ef57e05b456008e178` (`assets/logo` and `assets/fonts`). The fonts are under the SIL Open Font License 1.1, reproduced alongside them. The lockup and favicon are Hypercerts Foundation marks: the `LICENSE` copied with them grants no right to use them for anything else, so a white-label deployment must replace them.

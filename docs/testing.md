# Testing Entryway

This guide explains how to run native checks, local Atmosphere in a Box (AiaB) integration suites, CI jobs, reference PDS updates, and diagnostic suites.

## Boundaries and prerequisites

Install Docker Compose v2, Node.js 26, Python 3, Git, Bash, `curl`, and `flock` on the host for live integration tests. Atmosphere in a Box `v1.0.0` (`aiab` Go CLI) is automatically downloaded and SHA-256 verified into `tests/.runtime/bin/` by `tests/atmosphere/aiab-bin.sh` (or supply `AIAB_BIN` to use a pre-installed binary). Install `openssl` on `PATH` for the operator CLI contract test (`pds-registry-cli.test.mjs`, which skips without it) and for `npm run test:registry-transport` (which requires `openssl` to generate loopback certificates).

Run dependency installation, formatting, linting, syntax, type checking, builds, unit and offline contract tests, schema checks, and architecture checks natively with Node.js 26 (see [Development: automated CI checks](#development-automated-ci-checks)). Run PostgreSQL database contracts locally with `npm run test:pg` (ephemeral tmpfs PostgreSQL container, no full sandbox). Run multi-service integration and end-to-end tests through Atmosphere in a Box containers (with Playwright 1.66.0); do not start live application servers on the host. The one live check outside AiaB is the standalone image smoke check (`tests/support/container-smoke.sh`, CI job `image`). Besides the single-node image, it starts two `multi-node` Entryway replicas on one PostgreSQL behind the shipped ingress and checks distribution, graceful stop, kill, an unready replica and no ready replica against the accepted failover bounds; those steps live in `tests/support/container-smoke-multi-node.sh`, which only the smoke check sources.

`tests/atmosphere/` owns sandbox installation scripts, stack templates, examples, and provenance, initializing a disposable Atmosphere in a Box workspace via `aiab v1.0.0` (pinned to `e3b32aab6b177b9c6727ba42c9304397a800add4` with checksums in `tests/atmosphere/aiab-release.json`). The reference manifest is `tests/sandbox.json`. Generated runtime trees stay untracked; stack installation and application runtime run as separate phases.

### How `fresh` isolates sandboxes

`./tests/local.sh fresh` runs five groups in parallel, each in its own disposable sandbox:

- `journeys`: `browser`, `contracts`, and `resilience`
- `migration`: `migration` and `interop-acceptance`
- `incoming`: `incoming-public-journey` and `incoming-public-failures`
- `registry`: `registry-placement`, `registry-mode-change`, and `registry-rotation` (see [Registry gates](#registry-gates))
- `faults`: `plc-recovery`, `process-crash`, `managed-recovery`, and `authority-drills`

Steps inside a group run sequentially because later steps read accounts created by earlier steps or restart shared containers. Expect roughly five sandboxes' worth of CPU and memory.

Each group creates a unique `hypercerts-entryway-<timestamp>-<pid>-<group>` project in a temporary checkout, selects a subnet with `--subnet auto`, and validates `sandbox access --json`. Cleanup removes only that project, its volumes, and its temporary checkout without modifying host DNS or stopping other projects. Failed state is kept only when requested with `KEEP_FAILED_SANDBOX=1` or when scoped cleanup itself fails.

### Registry enrollment on startup

Every sandbox enrolls its PDS registry before running tests. At the end of `./tests/local.sh up`, `registry-enroll` calls `/xrpc/org.hypercerts.entryway.admin.*` to stage, check, attest, and associate both sandbox PDS instances, activate the registry, and enable both hosts. It also writes the resolved PLC container image to `sandbox-plc-image.txt` and the run receipt.

`npm run test:ci-lifecycle` enforces this order (`prepare` -> `up` -> suite steps) across `fresh-group`, every live CI job, and the resilience profile runner. Harness code opens the live authority database through `tests/support/sandbox-registry.mjs`. Sandbox stacks set `ENTRYWAY_TEST_CLIENT=1` to mount the synthetic OAuth test client; never set it in a deployment.

## Configuration and artifacts

Runtime settings come from environment variables. `SERVICE_CONFIG_PATH` is optional with no default and points to a JSON file whose keys remain active unless overridden by an environment variable.

- `DATABASE_BACKEND` selects `sqlite` or `postgresql`; `DEPLOYMENT_MODE` selects `single-node` or `multi-node`.
- SQLite writes `account-authority.sqlite` under `STATE_DIRECTORY` (default `/data`); PostgreSQL requires `DATABASE_URL` (see [Database configuration](database.md)).
- Diverged or unrecognized schemas fail closed with `SchemaConflict`; do not resume a sandbox from an incompatible schema generation.

The following table lists the main harness environment variables:

| Environment variable | Purpose |
| --- | --- |
| `KEEP_FAILED_SANDBOX=1` | Retain a failed disposable sandbox and its volumes for inspection |
| `SANDBOX_CHECKOUT` | Override the runtime checkout path for persistent runs |
| `SANDBOX_PROJECT` | Override the owned Docker Compose project name |
| `ACCEPTANCE_REPORT_DIR` | Override the directory where phase logs and reports are written |
| `TEST_IMAGES=test` | Skip building the browser image during `./tests/local.sh up` |
| `DATABASE_DOMAIN=<domain>` | Run a single database contract domain from `tests/support/database-domains.mjs` |
| `DATABASE_CONTRACT_TEST_TIMEOUT_MS=<ms>` | Fail a database contract that runs longer than this (default `180000`); see [PostgreSQL contract databases](#postgresql-contract-databases) |
| `BROWSER_GROUP=account\|oauth` | Run only the account-lifecycle or OAuth subset of the default browser suite. The admin console spec is in `oauth` |
| `PLAYWRIGHT_WORKERS=<n>` | Override default browser worker count (defaults to `1`) |
| `SANDBOX_SNAPSHOT=1` | Restore local-only Golden Base Snapshot if present (`tests/support/sandbox-snapshot.mjs`; refused in CI) |
| `AIAB_BIN=<path>` | Use an already-installed `aiab` binary instead of downloading into `tests/.runtime/bin/` |

Default persistent runs generate `tests/.runtime/atmosphereinabox`; `./tests/local.sh down` stops services while retaining volumes and state. `fresh` generates its own runtime path, project name, and report directory under `tests/artifacts/<run>/<group>` (with per-group console logs in `tests/artifacts/<run>/<group>.log`). Never include sandbox state, generated credentials, OTPs, access tokens, or private CA material in reports.

## Commands

Run all commands from the repository root. `npm run test:e2e:atmosphere` is an optional alias for `./tests/local.sh fresh`. The following table lists primary targets; inspect `tests/local.sh` for the complete list of subcommands:

| Command | Purpose and scope |
| --- | --- |
| `./tests/local.sh fresh` | Full five-group parallel disposable run with automatic cleanup |
| `./tests/local.sh fresh-group <steps>` | Run named steps sequentially in one disposable project |
| `./tests/local.sh prepare` | Install sandbox CLI dependencies and validate project configuration |
| `./tests/local.sh up` | Build and start the sandbox, enroll the registry, and build test images |
| `./tests/local.sh snapshot-capture` | Capture a local-only Golden Base Snapshot after `prepare` and `up` (refused in CI) |
| `./tests/local.sh snapshot-restore` | Restore a matching local-only Golden Base Snapshot into `SANDBOX_CHECKOUT`, replacing the project's current volumes via `compose down --volumes` — use a disposable project or back up state you need to retain (refused in CI) |
| `./tests/local.sh status` | Show container status for the current project |
| `./tests/local.sh down` | Stop the current project while retaining volumes and state |
| `./tests/local.sh all` | Run `prepare`, `up`, and all 9 ordered single-project acceptance steps |
| `./tests/local.sh browser` | Run browser scenarios in the owned project after `up` |
| `./tests/local.sh contracts` | Run contract scenarios in the test container after `up`. It first recreates the sandbox `dns` service with the `own-domain.test` zone, which answers `_atproto.<24 characters>.own-domain.test` with the TXT record `did=did:plc:<those characters>`, so the own-domain handle contract needs no record created in advance. It proves the DNS lookup only: Entryway refuses private addresses and `.test` over HTTPS, so the HTTPS proof is checked on staging |
| `./tests/local.sh migration` | Run synthetic external-source migration with two Entryway restarts |
| `./tests/local.sh migration-resume` | Resume a reviewed interrupted migration fixture |
| `./tests/local.sh reverify` | Re-check an already completed migration fixture |
| `./tests/local.sh interop-profile` | Raw product interop profile (exit 0 once the moderation route exists) |
| `./tests/local.sh interop-acceptance` | Run `interop-profile` and assert that it passed with the moderation route present |
| `./tests/local.sh plc-recovery` | Five synthetic PLC and cache recovery cases |
| `./tests/local.sh process-crash` | Two SIGKILL crash drills (`before-pds` 120s lease, `after-pds` 15s lease) |
| `./tests/local.sh managed-recovery` | Managed-migration consumed-success and observe-to-retry recovery drills |
| `./tests/local.sh authority-drills` | Two-PDS backup/restore and issuer/fleet key rotation drills |
| `./tests/local.sh resilience` | Disruptive Entryway outage and core-stack restart check (run alone, last) |
| `./tests/local.sh database-contracts` | Run SQLite and PostgreSQL contract suites plus one-node PostgreSQL profile |
| `./tests/local.sh database-dialects` | Run SQLite and PostgreSQL contract suites after `up` (skips app profile) |
| `./tests/local.sh database-profile` | Run the one-node PostgreSQL login/restart/`pg_dump`/`pg_restore` profile |
| `./tests/local.sh resilience-profiles` | Run all three deployment profiles (SQLite, 1-node PG, 2-node PG); the 2-node profile also sends traffic through the shipped ingress image (service `shipped-ingress` in `tests/atmosphere/stacks/entryway-profile-shipped-ingress.yaml`), which later two-node traffic tests should target instead of adding another proxy |
| `./tests/local.sh registry-placement` | Registry placement order, drain, unhealthy exclusion, explicit host (CI) |
| `./tests/local.sh registry-mode-change` | Stock-to-staged mode change mechanics on stock hosts (CI) |
| `./tests/local.sh registry-rotation` | Outbound password, inbound token, and keyring rotation (CI) |
| `./tests/local.sh fresh-group registry-placement-two-node` | Concurrent placement and drain race on two-node PostgreSQL (local) |
| `./tests/local.sh fresh-group registry-skew` | Configuration skew between two serving PostgreSQL nodes: activation, verifier-target and health-contact changes with one node not restarted (CI job `registry-skew`) |
| `./tests/local.sh fresh-group registry-drain` | Full drain `pds1` -> `pds2`, restart, retention release, and retire (local) |
| `./tests/local.sh fresh-group registry-drain-cancel` | Stopped source, `drain-cancel`, `enable`, and second drain run (local) |
| `./tests/local.sh fresh-group registry-existing-pds` | Existing stock PDS onboarding: export, dry run, batched import and completed re-run, PLC key rotation, activation, host enablement, and a new signup placed on an enabled host (local) |
| `./tests/local.sh incoming-mode-change` | Mode change with an active staged migration across restart (local) |
| `./tests/local.sh incoming-staged-drain` | Drain a staged destination holding an unfinished incoming transfer (local) |
| `./tests/local.sh incoming-public-mechanisms` | Bounded stock PDS mechanism checks (`node --test`, not Playwright) |
| `./tests/local.sh spaces-qualification` | Live Spaces qualification across `pds1` and `pds3` (`#atproto_kem`, `space:` OAuth, memberspace sync, access parity, and Entryway-origin `501 MethodNotImplemented`) (CI job `spaces`) |
| `./tests/local.sh incoming-public-journey` | Public incoming journey in default blob-bearing shape (CI) |
| `./tests/local.sh fresh-group incoming-public-shapes` | Public incoming journey across all four repository shapes (local) |
| `./tests/local.sh incoming-public-failures` | Public incoming failure, identity, and restart cases (CI) |
| `./tests/local.sh fresh-group incoming-two-node` | Public incoming journey on two-node PostgreSQL in both node orders (local) |
| `./tests/local.sh incoming-late-cutover` | Staged incoming migration (local) |
| `./tests/local.sh public-return-roundtrip` | Staged public return round-trip (same-host reuse and different-host return, including authority/member Spaces, external `pds3` Space writes, Space-only blobs, `#atproto_kem`, and `completeSpacesMigration` settlement) (CI) |
| `./tests/local.sh incoming-goat-journey` | Public incoming journey using patched `goat` CLI client (local) |
| `./tests/local.sh incoming-moover-journey` | Public incoming journey using forked PDS MOOver web UI (local) |
| `./tests/local.sh incoming-arrival-live` | Internal arrival provisioning and lost-response recovery drill (local) |
| `./tests/local.sh fresh-group account-lifecycle-two-node` | Cross-node grant revocation and token expiry on PostgreSQL (local) |
| `./tests/local.sh fresh-group rolling-restart-two-node` | Sign-in, authorization and refresh in flight across a staggered restart of two PostgreSQL nodes, with a request loop through the shipped ingress (CI job `rolling-restart`) |
| `./tests/local.sh fresh-group cross-entry-incoming-first` | Pending incoming arrival refusing managed move on another node (local) |
| `./tests/local.sh fresh-group cross-entry-managed-first` | Held managed move refusing incoming preparation on another node (local) |
| `./tests/local.sh transfer-history` | Managed moves A->B->C and retained-host return A->B->A with restart (local) |
| `./tests/local.sh managed-return-restart` | Managed return A->B->C->A with held PLC response and SQLite restart (local) |
| `./tests/local.sh departure-facts` | Diagnostic snapshot, restore, and parallel probe legs (local) |

The `migration` and `resilience` commands share a lock to prevent concurrent fixture mutation. Run `resilience` alone after earlier suites have populated browser sessions (see [Resilience flow](../tests/flows/resilience.md)).

### Registry gates

Registry tests run against an enrolled sandbox where `up` has already staged, checked, attested, associated, and enabled both hosts.

Per-PR CI job `registry` runs three steps in order (rotation last because it rewrites sandbox secrets):

- **`registry-placement`** (`accounts`, `drained`, `unhealthy`, `recovered`): verifies implicit signup lands on the highest-priority host, explicit host selection works, drained or stopped hosts are skipped (explicit requests return `PdsLifecycleIneligible`), and a recovered host re-enters placement automatically.
- **`registry-mode-change`**: moves `pds1` from stock to staged and back via `stage-successor`, `check`, and `promote`. Verifies `PdsModeChangeBlocked` during unfinished work, `ArrivalDestinationChanged` for stale unclaimed offers, and clean completion of a fresh stock arrival. CI uses stock hosts where the mode flag is Entryway's registry declaration only (`fixture-declaration=configurationApplied`).
- **`registry-rotation`**: rotates `pds2`'s outbound admin password and inbound callback token via successor revisions, verifies `revoke-callback` revokes the token across every revision of the host, and rotates Entryway's registry keyring via `rewrap` across restarts.

Per-PR CI job `registry-skew` runs one gate on its own sandbox:

- **`registry-skew`**: runs two nodes on an isolated PostgreSQL authority inside the sandbox. After activation both nodes report `fingerprint.authority` `bootstrap` while `authorityPhase` is `registry-serving`; after one restart only `authority` differs between the nodes; after both restart the digests match. The ingress behaviour in the same window is covered by `fresh-group registry-bootstrap`, which stays a local target; this gate runs in CI. The gate then changes verifier targets: one node restarts with an added origin (the existing host is unaffected although the digests differ), then with a changed address list for the associated host (the upgraded node refuses checks with `OperationConflict`, the lagging node refuses the new fingerprint, and monitoring pauses once both nodes run the new list), after which `policy`, `check` and `reauthorize` restore the host. The CA bundle is not changed. It also changes the `fleet` health contact on one node, stops `pds1` to open an incident and checks in Mailpit that exactly one of the two addresses is notified and that the recovery notice goes to the same address; after both nodes have restarted, the next incident notifies only the changed address. Only the `fleet` role is exercised. The gate finally runs the two-phase keyring rotation with one node behind in each phase, and pins these behaviours: the lagging node answers `rewrapKeyring` with `PdsRegistryKeyringMismatch`; a node whose keyring lacks a referenced key refuses to start with `PdsRegistryKeyUnavailable`; once another node writes under the new key, the lagging node answers `/_readyz` 503 `unavailable` and refuses requests until it is restarted with both keys, while the other node keeps serving and can rewrap; a second `rewrapKeyring` after every node has restarted changes nothing; removing the old key node by node afterwards works on both nodes; a node restarted with the same key ID and other key bytes stays ready and passes the key-status check, reports a different `fingerprint.keyring.keyChecks` value, and cannot read stored credentials. The single-node CI gate `registry-rotation` is unchanged.

Local and release acceptance targets (not run in per-PR CI; run one at a time in a fresh project):

- **`fresh-group registry-placement-two-node`**: runs concurrent implicit and explicit signups across two PostgreSQL nodes alongside a concurrent `drain`, asserting consistent outcomes against ingress receipts. Stale-health exclusion is covered by `DATABASE_DOMAIN=registry ./tests/local.sh fresh-group database-contracts`.
- **`incoming-mode-change`**: runs mode changes in both directions on the recorded image while a staged migration is claimed across an Entryway restart.
- **`incoming-staged-drain`**: drains `pds1` on the recorded image while it holds a claimed, deactivated incoming transfer, verifying new-placement exclusion, pinned recovery completion across restart, and retirement refusal while arrival obligations remain (see [Host drain flow](../tests/flows/host-drain.md)).
- **`fresh-group registry-drain`** and **`fresh-group registry-drain-cancel`**: verify active host draining (`pds1` -> `pds2`), Entryway restart continuity, stopped-source pause (`sourceReadable=false` over 70 seconds), forward-only `drain-cancel`, `enable` refusal (`PdsDrainConflict`), `release-retention`, and guarded `retire` (for the full walkthrough, see [Host drain flow](../tests/flows/host-drain.md)). Leave `SANDBOX_PROJECT` unset; both default to single-node SQLite, or accept the two-node PostgreSQL env vars (`DATABASE_BACKEND=postgresql DEPLOYMENT_MODE=multi-node ENTRYWAY_PROFILE_NODE_COUNT=2 DATABASE_URL=postgresql://authority_owner@entryway-postgres/account_authority`). Because the drain worker moves one account every 30 seconds per node, expect roughly 15 minutes for `registry-drain` and 25 minutes for `registry-drain-cancel` after startup.
- **`fresh-group registry-existing-pds`**: onboards two stock PDS hosts (`pds3`, `pds2`), on the recorded image. It starts with the authority in `bootstrap`, exports from stopped SQLite snapshots, checks a dry run writes nothing, imports `pds3` in batches of two, and asserts that re-running the finished import sends no batches (`alreadyCompleted: true`) and leaves the session completed with its counts unchanged. It then activates the authority into `registry-serving`, imports `pds2` with `--trust-unconfirmed-emails`, enables both hosts, and runs the sign-in and write journeys for each imported account class, including an account taken down on the PDS before the export: the import keeps it, its takendown session opens the repository export and the three PLC and deactivation methods, the PDS refuses it the `createAccount` service token (current stock behavior), and a reversal and a new takedown through Entryway reach the PDS. Finally it creates one new account through Entryway and asserts it is placed on `pds3`. Like the drain steps it runs alone, in a project the run creates (leave `SANDBOX_PROJECT` unset), and is single-node SQLite only.
- **Registry fixture profiles**: run isolated bootstrap and operator profiles via `./tests/local.sh fresh-group registry-bootstrap` (two bootstrap nodes on a disposable PostgreSQL database verifying `main-keyring=unchanged`; never target a shared sandbox), `fresh-group registry-stock-check`, and `fresh-group registry-operator`. Note that stock PDS containers receive distinct inbound callback tokens and never mount Entryway's global admin password; the pinned PDS does not initiate admin callbacks.

Native registry checks run in CI `checks`: `npm run test:registry-transport` exercises pinned TLS targets, post-drain historical routing, and stock incoming claims over TLS (requires `openssl`), and `tests/support/registry-admin.test.mjs` runs inside `npm run test:incoming-helpers`.

### Incoming migration targets

Four `tests/local.sh` targets test incoming migration through Entryway's public browser pages and XRPC routes using the repository's public-endpoint client against an independent stock source PDS (see [Incoming public migration flow](../tests/flows/incoming-public-migration.md) for step-by-step assertions):

- **`incoming-public-journey`** (CI job `incoming`): migrates one blob-bearing account, checking signed PLC handoff, three malformed-CAR refusals, full record and blob byte integrity, recovery-key ordering, destination OTP sign-in, independent browser OAuth DPoP write/refresh/revocation, confidential-client OAuth, and deactivated-source session limits.
- **`incoming-public-failures`** (CI job `incoming`): runs refusal, conflict, pending-account, PLC head-divergence, and Entryway restart cases across fresh moves.
- **`fresh-group incoming-public-shapes`** (local): runs the full journey serially for empty, blob-free, blob-bearing, and multi-collection repositories.
- **`fresh-group incoming-two-node`** (local): runs the journey on two-node PostgreSQL in both node orders (`entryway-first` and `entryway-replica-first`).

Current coverage boundaries for incoming migration:

- No unmodified third-party migration tool has been qualified; patched `goat` and forked PDS MOOver serve as corroborating harnesses outside core acceptance.
- Abandoned published handoffs still leave Entryway's rotation key on the DID until manually removed at the source.
- Not yet covered live: single-guard activation across every entrypoint, interruption mid-provisioning, source writes after export, multi-node failure/CORS-preflight cases, and invitation-required sandboxes.
- Lost-lease continuation is covered only by contract tests (refusing the stale owner, not completing the move under the successor); a DID becoming hosted after preparation is covered by unit tests.
- Playwright HTML/JSON reports stay inside the unmounted container path `/app/tests/artifacts`; only phase logs under `ACCEPTANCE_REPORT_DIR` persist.

### Public incoming journey

Run the default blob-bearing journey after `up`:

```sh
./tests/local.sh incoming-public-journey
```

This runs `tests/browser/incoming-public-journey.spec.mjs` with `INCOMING_PUBLIC_JOURNEY=1` (or `INCOMING_PUBLIC_SHAPES=1` for all four repository shapes via `incoming-public-shapes`). Every shape verifies a changed destination commit revision via `checkAccountStatus` so empty-repo imports are distinguished from no-ops, and blob-bearing and multi-collection shapes verify stock PDS refusals on three malformed CAR inputs.

Verify spec discovery without a sandbox:

```sh
INCOMING_PUBLIC_JOURNEY=1 npx playwright test --config tests/playwright.config.mjs --list
INCOMING_PUBLIC_SHAPES=1 npx playwright test --config tests/playwright.config.mjs --list
```

For browser and mechanism runs, the controller writes a private allowlisted `incoming-access.json` and mounts it read-only at `/run/incoming-access.json` (`INCOMING_ACCESS_PATH`). Run bounded stock PDS mechanism checks with `./tests/local.sh incoming-public-mechanisms` (which always sets `INCOMING_PUBLIC_MECHANISMS=1` and overlays Mailpit SMTP onto `pds3`), or run the offline subset natively:

```sh
env -u INCOMING_PUBLIC_MECHANISMS -u INCOMING_ACCESS_PATH node --test \
  tests/contracts/incoming-public-mechanisms.test.mjs
```

### Public incoming journey on two nodes

Run the two-node PostgreSQL incoming journey in a disposable project:

```sh
./tests/local.sh fresh-group incoming-two-node
```

`fresh-group` exports `DATABASE_BACKEND=postgresql`, `DEPLOYMENT_MODE=multi-node`, `ENTRYWAY_PROFILE_NODE_COUNT=2`, and `DATABASE_URL` before `prepare` and `up` so both `entryway` and `entryway-replica` run behind the profile ingress. Run this step alone in its group.

The spec (`INCOMING_TWO_NODE=1`) runs two Playwright projects (`entryway-first` and `entryway-replica-first`), pinning consecutive Entryway stages to alternating nodes via `x-profile-node` and tagging requests with `x-profile-stage` for receipt checks at `/__profile/receipts` and `/__profile/nodes`. The confidential client's redirect flow uses context-wide extra headers rather than URL routing. Destination PDS imports and stock-forwarded `activateAccount` calls are observed rather than pinned. Because Playwright's active request routing answers CORS preflights itself, real CORS preflight checks run in the single-node journey and `tests/contracts/contracts.test.mjs` against `tests/support/entryway-ingress.Caddyfile`.

List the two-node selection without a sandbox:

```sh
INCOMING_TWO_NODE=1 npx playwright test --config tests/playwright.config.mjs --list
```

### Public incoming failure cases

Run the failure and restart suite after `up`:

```sh
./tests/local.sh incoming-public-failures
```

This runs three browser phases selected by `INCOMING_PUBLIC_FAILURES=1` and `INCOMING_FAILURES_PHASE`:

- **`cases`** (`incoming-public-failures.spec.mjs` and `incoming-public-identity.spec.mjs`): expired and foreign source JWTs, taken email/handle/DID, lost `createAccount` response and `/incoming/recover`, pending account guards, creation without `recoveryKey`, and source `updateHandle` PLC head divergence before creation or before handoff submission.
- **`before-restart` and `after-restart`** (`incoming-public-restart.spec.mjs`): publishes a handoff, restarts the Entryway container (verifying `.State.StartedAt` changed or failing with `RESTART_NOT_OBSERVED`), renews the arrival code, replays the handoff, and runs `createAccount` (first asserting 403 `AccountMismatch` with a `submitPlcOperation` JWT). Inter-phase state lives in a temporary mode-`0600` file outside `ACCEPTANCE_REPORT_DIR` that is removed on exit.

Rate-limit headroom matters when editing this suite: `cases` plus the preceding journey stay within the fixed 10-minute database-backed per-IP limits (30 for `/incoming/prepare` and `createAccount`) and the 5-code per-address email limit (the `cases` destination address uses 4 codes: preparation, email sign-in, OAuth sign-in by DID and recovery, so add at most one more sign-in to that address).

List the three selections without a sandbox:

```sh
INCOMING_PUBLIC_FAILURES=1 npx playwright test --config tests/playwright.config.mjs --list
INCOMING_PUBLIC_FAILURES=1 INCOMING_FAILURES_PHASE=before-restart npx playwright test --config tests/playwright.config.mjs --list
INCOMING_PUBLIC_FAILURES=1 INCOMING_FAILURES_PHASE=after-restart npx playwright test --config tests/playwright.config.mjs --list
```

### Staged, third-party client, and local acceptance targets

The following local targets exercise staged mode, external client stacks, visual states, cross-node policies, and managed transfer history:

- **Staged incoming migration and public return:** `./tests/local.sh incoming-late-cutover` runs on the recorded reference image, verifying deferred cutover, mid-transfer handle change and `/incoming/reapprove`, source-key retirement, and direct PDS submission. `./tests/local.sh public-return-roundtrip` (`PUBLIC_RETURN_ROUNDTRIP=1`, run in the `public-return` CI job) verifies same-host retained-actor reuse (including changed-handle synchronization after cutover) and different-host public return with `retainedSources` preservation. `./tests/local.sh incoming-before-signed-submit` and `./tests/local.sh incoming-after-signed-publication` test restart continuity around staged publication.
- **Patched `goat` client (`INCOMING_GOAT_JOURNEY=1`):** `./tests/local.sh incoming-goat-journey` builds the pinned `goat` binary with `tests/support/goat/entryway-incoming.patch`, passes `--skip-preferences` (no AppView in sandbox) and `--pause-after-import 320s` to force a tracked token refresh after the 300-second access token expires (takes ~6 minutes), redacts secrets from output, and verifies the migrated account and deactivated source.
- **Forked PDS MOOver UI:** `./tests/local.sh incoming-moover-journey` starts the `pds-moover` compose profile at `https://moover.atmosbox.internal`, drives Chromium through the Entryway migration mode and the source account's deactivation with MOOver's own OAuth permission, routes `plc.directory`, slingshot, and Cloudflare DNS-over-HTTPS (DoH) to sandbox hosts, and removes the `pds-moover` container on exit.
- **Internal arrival provisioning drill:** `./tests/local.sh incoming-arrival-live` exercises internal preparation/admission/provisioning and applied-but-lost creation/deactivation recovery by restarting both owned destination PDS containers (run alone; keep private artifacts unpublished).
- **Two-node account lifecycle:** `./tests/local.sh fresh-group account-lifecycle-two-node` tests cross-node grant revocation, refresh refusal, and real DPoP access-token expiry on two-node PostgreSQL (`account-lifecycle-two-node.log`).
- **Rolling restart of two nodes:** `./tests/local.sh fresh-group rolling-restart-two-node` restarts `entryway`, then `entryway-replica`, while one journey is in flight: a sign-in code requested from node A and verified on node B after A was replaced; an authorization opened before any restart and approved after both nodes were replaced; a refresh token used on each replacement, then the spent token refused (the provider revokes the session). The controller proves each restart by container start time and by `/__profile/nodes` before it answers the browser run, and the journey checks that each node has a new instance ID and an unchanged configuration fingerprint. A request loop through the shipped ingress image sends two `GET` and two unauthenticated `POST` requests in turn throughout. The verdict requires every response to come from a node, `GET` 200 and `POST` 401, no 5xx, no connection failure, no answer from a replaced process once its replacement is ready, and a loop that spans both restarts. Reports: `rolling-restart-two-node.log`, `rolling-restart-requests.jsonl`, `rolling-restart-triggers.jsonl` and `rolling-restart-report.json`.
- **Cross-entry transfer refusals:** `./tests/local.sh fresh-group cross-entry-incoming-first` (pending incoming arrival refuses managed move on replica) and `./tests/local.sh fresh-group cross-entry-managed-first` (barrier-held managed move on `pds2` -> `pds1` refuses incoming preparation on replica with 403 `ArrivalProofRequired`; run alone because it temporarily recreates the primary with a test barrier).
- **Managed transfer history and return:** `./tests/local.sh transfer-history` runs A->B->C (empty and populated) and A->B->A retained-host return across an Entryway restart, verifying original repository key reuse, record/blob integrity, and single PLC extension. `./tests/local.sh managed-return-restart` tests A->B->C->A with a held PLC response, SQLite restart, and observe-only recovery.
- **Visual gallery:** Start from a clean Git worktree (no uncommitted or untracked files — `browser()` exits if `git status --porcelain` is non-empty when `VISUAL_GALLERY_RUN_ID` is set). Capture desktop (1440x900) and mobile (390x844) screenshots of all account and OAuth states into a fresh report directory, verify `visual-gallery/index.html` has no missing pairs, and keep synthetic artifacts private:

```sh
run=visual-$(date +%s)
report="$PWD/tests/artifacts/$run"
VISUAL_GALLERY_RUN_ID="$run" ACCEPTANCE_REPORT_DIR="$report" \
  ./tests/local.sh fresh-group browser contracts
# Optional: re-verify the generated gallery directly (browser() already runs this check):
node tests/browser/support/visual-gallery.mjs \
  "$report/visual-gallery" "$(git rev-parse HEAD)" "$run"
```

## Development: automated CI checks

`.github/workflows/ci.yml` defines a gated, parallel, selective pipeline:

1. `changes` classifies modified paths via `scripts/ci-changes.mjs` (fail-closed: full suite on `main`, `workflow_dispatch`, and changes to core/shared/CI files; scoped live jobs on docs-only or isolated feature PRs).
2. Tier-1 fast gate: `checks` (native Node.js 26 static checks, lint, typecheck, architecture, schema, build, and fast native suites) and `build-images` (builds the shared runtime and OAuth app images once and fetches the verified `aiab` binary) run in parallel right after `changes`.
3. Tier-2 parallel execution starts as soon as `checks` passes:
   - `unit-tests` runs `npm run test:unit` (parallel SQLite/offline contracts) and `npm run test:incoming-reconciliation`.
   - `transfer-helpers` runs `npm run test:transfer-helpers` when selected by `changes`.
   - `database-pg` runs PostgreSQL database contract domains in parallel against GitHub Actions service containers for PostgreSQL 18 (`postgres:18.7-trixie`), one job per domain.
   - Live sandbox jobs reuse the built images and `aiab` binary and run in parallel. They register every owned project in a manifest (`scripts/ci-ownership.py`) for guaranteed `always()` cleanup. The jobs are:
     - **Browser:** `browser-account` and `browser-oauth`, which also runs the admin console.
     - **Migration:** `migration`, `incoming-journey`, `incoming-failures` and `public-return`.
     - **Registry:** `registry` and `registry-skew`.
     - **Resilience:** `faults`, `process-crash` and `rolling-restart`.
     - **Deployment profiles:** `profiles`, including `postgresql-profile`.
   - `profiles-assert` verifies the three deployment profile reports natively on Node.js 26.
   - The `image` job runs `tests/support/container-smoke.sh` (the sole live check outside AiaB).
   - `registry-skew` runs when a pull request touches the registry, keyring or verifier code or the rollout tests (`run_rollout` in `scripts/ci-changes.mjs`), and on every full run. `rolling-restart` runs under the same selector, which also fires when a pull request touches `ingress/`, the rolling-restart tests, or sign-in, OAuth and account code (`src/features/oauth-authorization/`, `src/oauth/`, `src/features/email-login/`, `src/accounts/`).
4. `ci-gate` aggregates every downstream job so branch protection needs a single required check.

### Native checks

Reproduce the CI `checks` job natively on Node.js 26 from the repository root:

```sh
npm ci --ignore-scripts
npm rebuild better-sqlite3 esbuild
npm ci --ignore-scripts --prefix scripts/lint
npm run test:hooks
npm run format:check
npm run lint
npm run check
npm run typecheck
npm run check:architecture
npm run test:architecture
npm run schema:check
npm run build
npm run ingress:page:check
npm run test:unit
npm run test:incoming-reconciliation
npm run test:incoming-helpers
npm run test:transfer-helpers
npm run test:registry-transport
npm run test:ci-lifecycle
```

To run the full PostgreSQL database contract suite locally without starting an Atmosphere in a Box sandbox (requires rootless Docker):

```sh
npm run test:pg
# Or focus a single domain:
DATABASE_DOMAIN=identity npm run test:pg
```

Key setup details:

- Use `--ignore-scripts` with the explicit `npm rebuild better-sqlite3 esbuild` step rather than plain `npm install` or `npm ci` so upstream lifecycle scripts do not alter Git hooks.
- Run `npm run hooks:install` once locally to install the Entryway pre-commit launcher (not run in CI). It invokes Lefthook's shared `entryway-checks` jobs against the working tree without stashing, and refuses to overwrite an existing custom hook or configured `core.hooksPath`.
- `npm run build` compiles Svelte SSR entries into `dist/ssr`; run it before contract tests that load renderers. ESLint and Svelte check dependencies stay isolated under `scripts/lint`.

### Measure several nodes on one database

`tests/contracts/multi-node-measurement.test.mjs` measures what one, two and three Entryway node processes cost on the shared authority lock, with 2 and 20 registered hosts and pool sizes of 10 and 3. It is skipped unless `MULTI_NODE_MEASURE=1` and the backend is PostgreSQL. Run it alone, with no other database work on the machine:

```sh
MULTI_NODE_MEASURE=1 DATABASE_CONTRACT_CONCURRENCY=1 DATABASE_DOMAIN=registry npm run test:pg
```

The command also runs the rest of the `registry` domain. The measurement prints one JSON document and writes it to `tests/artifacts/multi-node-measurement.json`. It asserts no threshold. Put the numbers in the pull request with the conditions the document records, never in the repository.

### Measure drain bookkeeping on a large host

`tests/contracts/pds-drain-measurement.test.mjs` measures what the store calls of a host drain cost on the shared authority lock on a host with 15,000 accounts: the drain start, the status read and top-up of one worker pass, the last top-up and completion, and the status read after the run has ended. It is skipped unless `PDS_DRAIN_MEASURE=1` and the backend is PostgreSQL. Run it alone, with no other database work on the machine:

```sh
PDS_DRAIN_MEASURE=1 DATABASE_CONTRACT_CONCURRENCY=1 DATABASE_DOMAIN=registry npm run test:pg
```

The command also runs the rest of the `registry` domain. The measurement prints one JSON document and writes it to `tests/artifacts/pds-drain-measurement.json`. Each call is one authority transaction timed on an idle schema, so its duration is the lock hold time plus the `BEGIN` and lock round trips. `calls` counts the statements the store issued under the lock and `rows` the rows they returned. `npm run test:pg` reaches PostgreSQL through a Node TCP bridge to the server's Unix socket on the same machine, with `fsync` off; the times therefore do not transfer to a deployment where every statement crosses a network, while the statement and row counts do. `PDS_DRAIN_MEASURE_ACCOUNTS` changes the host size. It asserts no threshold. Put the numbers in the pull request with the conditions the document records, never in the repository.

### Database domain matrix and live CI reproduction

Database contracts are partitioned by `tests/support/database-domains.mjs`. SQLite contracts run unfiltered natively in `npm run test:unit` (CI `checks`), and PostgreSQL contracts run in parallel in `database-pg` against a standalone PostgreSQL service container (locally via `npm run test:pg`). The one-node PostgreSQL application profile runs in the `profiles` matrix (`postgresql-profile`).

Run a focused domain locally (PostgreSQL via `test:pg`, both dialects after `up` via `database-dialects`, or a full disposable sandbox via `database-contracts`):

```sh
DATABASE_DOMAIN=identity npm run test:pg
# Both dialects against a running sandbox (after `./tests/local.sh up`):
DATABASE_DOMAIN=identity ./tests/local.sh database-dialects
# Or inside a disposable sandbox with the one-node PostgreSQL profile:
DATABASE_DOMAIN=identity ./tests/local.sh fresh-group database-contracts
```

To run only the two contract dialects after an existing `up`, use `DATABASE_DOMAIN=identity ./tests/local.sh database-dialects`. Unset `DATABASE_DOMAIN` for the full gate.

To reproduce a live CI job locally with manifest-tracked cleanup:

```sh
export SOURCE_CHECKOUT="$PWD"
export SANDBOX_PROJECT="hypercerts-entryway-ci-local-$(date +%s)-$$"
export SANDBOX_CHECKOUT="$PWD/tests/.runtime/$SANDBOX_PROJECT"
export ACCEPTANCE_REPORT_DIR="$PWD/tests/artifacts/$SANDBOX_PROJECT/reports"
export CI_OWNERSHIP_MANIFEST="$PWD/tests/artifacts/$SANDBOX_PROJECT/ownership.json"
source tests/support/rootless-docker.sh
python3 scripts/ci-ownership.py init "$CI_OWNERSHIP_MANIFEST"
python3 scripts/ci-ownership.py register "$CI_OWNERSHIP_MANIFEST" "$SANDBOX_CHECKOUT" "$SANDBOX_PROJECT"
bash tests/local.sh prepare
bash tests/local.sh up
# Run desired live gates, then clean up on success or failure:
python3 scripts/ci-ownership.py cleanup "$CI_OWNERSHIP_MANIFEST"
```

Local runs default to rootless Docker; GitHub-hosted CI sets `ENTRYWAY_DOCKER_CONTEXT=default`. Both paths validate the daemon endpoint, unset `DOCKER_HOST`, and refuse mismatched cleanup contexts. The summary filter (`scripts/ci-summary.py`) prints declared test names, counts, and fixed failure codes without leaking assertion values or private reports.

### PostgreSQL contract databases

This section is for contributors who run or write database contracts. The settings here apply to the test harness only; nothing in them changes how Entryway runs.

Each PostgreSQL contract gets its own database, so contracts never see each other's rows and PostgreSQL advisory locks (which are per database) never serialize unrelated tests. `tests/support/run-database-contracts.mjs` prepares them:

1. The runner creates a database named `contract_template_<id>` and migrates it once with the production `openDatabase`.
2. It exports the name as `CONTRACT_DATABASE_TEMPLATE` to the test processes.
3. The fixture in `tests/support/database-fixture.mjs` clones the template with `CREATE DATABASE ... TEMPLATE ...` for every test database, naming each clone `contract_template_<id>_<suffix>`. `openDatabase` still verifies the schema identity and the migration history of each clone, and finds nothing to migrate.
4. Each test file drops its clones with `DROP DATABASE ... WITH (FORCE)` when it finishes. When the run ends, the runner drops any clone of its run still present, for example after a crashed test process or an unacknowledged `CREATE DATABASE`, and then the template.

All handles opened with the same fixture `path` share one database, so the race contracts still use separate backend connections against one database.

The server role needs `CREATEDB`, which the `authority_owner` role of the disposable servers has. A clone is about 10 MB and lives until the end of its test file. A large domain such as `registry` therefore holds hundreds of clones at once, so allow several gigabytes of memory for a tmpfs data directory.

#### Contracts that need a fresh database

A contract that exercises fresh initialization, an upgrade, or a missing schema must not start from a migrated clone. Pass `{ fresh: true }` to `testDatabaseConfiguration(path, { fresh: true })` or `openTestDatabase(path, { fresh: true })`. The fixture then creates an empty private schema and `openDatabase` migrates it. `tests/contracts/schema-migrations.test.mjs` does this for every database it opens.

Without `CONTRACT_DATABASE_TEMPLATE`, for example when you run `node --test` on one file with `CONTRACT_DATABASE_URL` set, every test database is a fresh private schema.

#### Time limits

A stuck contract fails with a message instead of holding the run until the CI job times out.

| Limit | Default | What happens at the limit |
| --- | --- | --- |
| Test (`DATABASE_CONTRACT_TEST_TIMEOUT_MS`) | 180000 ms | Node's test runner fails the test. The value must be a positive integer. The same limit bounds the runner's template setup, which then drops the template and exits 1. |
| Worker command (`ownershipProcess`) | 10000 ms | The test fails and the worker process is killed. |
| Worker event (`event(name)`) | 30000 ms | The test fails and the worker process is killed. |
| Administrative connection | 30000 ms to connect, 60000 ms per statement | The fixture or runner call fails. |

A worker failure names the last command sent, the last event received, and the last output of the worker.

#### Disposable PostgreSQL servers

The servers behind the contracts trade durability for speed. They keep data in a tmpfs, set `fsync=off`, `synchronous_commit=off` and `full_page_writes=off`, and allow 300 connections. `tests/support/local-postgres.sh` defines the image and these settings for both local entry points:

- **`npm run test:pg`** starts one server on a private Unix socket with a loopback TCP bridge and removes it when the run ends.
- **`./tests/local.sh database-contracts` and `database-dialects`** start `<project>-contract-postgres-<pid>` on the sandbox network, reachable as `contract-postgres-<pid>`, for the PostgreSQL pass, remove it when the pass ends, and fail the step if it is still present. They forward `DATABASE_CONTRACT_CONCURRENCY` and `DATABASE_CONTRACT_TEST_TIMEOUT_MS` to the test container. The sandbox's durable `entryway-postgres` serves only the standalone PostgreSQL profile (`database-profile`) and sandboxes that start with `DATABASE_BACKEND=postgresql`.
- **CI `database-pg`** uses a tmpfs service container. A service container cannot take server options, so it keeps default durability and 100 connections. The runner clones the template there as well.

### Development: native incoming checks

When modifying incoming migration or transfer helpers, run the focused native suite:

```sh
npm run test:incoming-helpers
npm run test:transfer-helpers
npm run build
npm run test:unit
npm run test:incoming-reconciliation
npm run test:ci-lifecycle
```

`test:incoming-helpers` runs all 11 helper test files listed in `package.json` (covering Mailpit polling, incoming I/O, journey helpers, departure facts, registry hooks/HTTP/admin, and project access, and the rolling-restart verdict), which contract discovery under `tests/support/discover-contracts.mjs` skips. `test:transfer-helpers` runs offline managed-return, incoming guard/isolation, outward preflight, and departure-facts lifecycle tests under `tests/support/`. `test:incoming-reconciliation` runs fresh-process reconciliation outside the `--test-isolation=none` unit runner.

PostgreSQL cases skipped natively unless `CONTRACT_DATABASE_BACKEND=postgresql` is set require a managed sandbox. Start the sandbox's `entryway-postgres` with `DATABASE_BACKEND=postgresql ./tests/local.sh up`, then run incoming contracts inside the `test` container with `CONTRACT_DATABASE_BACKEND=postgresql` and `CONTRACT_DATABASE_URL=postgresql://authority_owner@entryway-postgres/account_authority`. The SQLite child-worker restart fixture does not cover PostgreSQL restarts.

## Bumping the reference PDS

Every sandbox PDS runs the one unmodified stock image recorded in `tests/atmosphere/pds-release.json` (see [PROVENANCE](../tests/atmosphere/PROVENANCE.md)). Every PDS mounts `tests/support/start-pds.mjs` at `/app/services/pds/start-pds.mjs` so it loads the image's own `@atproto/pds` from `/app/node_modules`, and runs as `0:0` because the base image sets no `USER` and the sandbox configurator writes mode-`0600` configs as root. A maintainer bumps the record when a new AiaB release ships; no scheduled job updates it.

Three fail-closed drift checks guard the recorded PDS release (`tests/atmosphere/pds-release.mjs`):

1. `tests/atmosphere/prepare.sh` runs `install.py`, which replaces the PDS image in the initialized AiaB workspace's `compose/pds.yaml` (the image AiaB runs for `pds3`) and in the managed `pds1` and `pds2` services with the one recorded image, and stops if `compose/pds.yaml` no longer has exactly one such image line.
2. `./tests/local.sh prepare` verifies that the pulled image's `/app/package.json` pins the recorded `@atproto/pds` version.
3. `./tests/local.sh up` verifies that every running PDS container (`pds1`, `pds2`, `pds3`, and `pds-history-c` when present) runs the recorded image and identical recorded `@atproto/pds` version in `/app/package.json` (`/xrpc/_health` is ignored because it reports the wrapper's distribution string).

Native unit tests in `tests/contracts/pds-release-drift.test.mjs` cover the pure comparison logic; the checks need Docker and the pinned `aiab` binary.

Follow this checklist when bumping the AiaB and PDS release:

1. Update `tests/atmosphere/PIN` to the new release commit, update `tests/atmosphere/aiab-release.json` with the new version and archive SHA-256 checksums, and update the revision and version in `tests/atmosphere/PROVENANCE.md` and this guide.
2. Update `tests/atmosphere/pds-release.json` with the exact digest-pinned stock `image`, the `@atproto/pds` version from its `/app/package.json`, and its `ENV` facts. `install.py` applies the image to AiaB's own `compose/pds.yaml`, so the release's own PDS image may differ.
3. Set `@atproto/pds` in `package.json` to the recorded version (`tests/contracts/pds-release.test.mjs` asserts parity), and re-check the `@atproto/jwk-jose` pin (`tests/contracts/dependency-graph.test.mjs`).
4. Re-derive version-dependent facts (environment defaults, helper names, KEM key behavior).
5. From 0.6.2 on, check the PDS `dns.Resolver` handling before relying on it.
6. Run all five live groups (`journeys`, `migration`, `incoming`, `registry`, `faults`).
7. Keep `tests/contracts/pds-version-mentions.test.mjs` passing by updating or removing allow-list entries affected by the bump.
8. Re-verify AiaB's backup/restore rule used by `tests/support/departure-facts-snapshot.mjs` (`state/` archived together with volumes while stopped, restored together) and confirm `sandbox up` keeps the registry verifier policy unchanged on restore.

## Test scope, operational evidence, and reporting

Contract discovery (`tests/support/discover-contracts.mjs`) runs `tests/contracts/*.test.mjs` and co-located `src/features/**/*.test.mjs` in sorted order with one JUnit report; run `tests/support/` helper tests explicitly. In a fresh sandbox, run `browser` before `contracts` so browser-created accounts exist. Browser email-proof tests must read the visible code from Mailpit rather than reading database outbox tokens directly, and must verify hidden selectors and wrong-code rejection.

Application images are project-scoped; rebuild images after source edits. AiaB networks have no external registry egress, so lockfile and dependency updates always run natively on the host.

### Scope boundaries

- **Synthetic migration fixture (`migration`):** exercises private source-fixture APIs and assumed custody across two Entryway restarts; it does not establish compliance with arbitrary live providers or public-protocol migration. Public-protocol acceptance requires normal credentials, public endpoints, different source/destination emails, and separate whole-PDS joining coverage.
- **Registry coverage:** `registry-placement`, `registry-mode-change`, and `registry-rotation` run in CI; `registry-drain` and `registry-drain-cancel` cover local/release host-to-host drain transfers (not per-PR CI); existing-deployment conversion remains separate work.
- **Admin console:** `tests/browser/admin-console.spec.mjs` runs in the `oauth` browser group. The sandbox cannot run the real administrator sign-in: OAuth providers, the stock PDS included, refuse a `client_id` under a reserved top-level domain, and the console's is `https://entryway.atmosbox.test/admin/oauth/client-metadata.json`. The spec adds an administrator with `addAdmin`, stores a session with the console's own store, checks that `pds3` refuses the console's `client_id`, and checks that a sign-in that cannot start creates no session. The sign-in itself, with an administrator, with another account and with a mismatched flow, is covered over HTTP with a stand-in provider in `tests/contracts/admin-interface.test.mjs`. Which server may sign a DID in is covered with the console's own OAuth client and stand-in servers in `tests/contracts/admin-sign-in.test.mjs`.
- **Moderation and lifecycle gaps:** `interop-profile` passes with account takedowns served, `tests/contracts/contracts.test.mjs` takes down a record and a blob on a stock PDS and reads a taken-down repository through Entryway, and `registry-existing-pds` exercises a takedown through Entryway and the PDS. The browser lifecycle suite preserves an open requested-identity/fresh-login risk and does not measure full access-token expiry after grant revocation. The [credential-lifetime defect](implementation-assessment.md#known-limits) remains unfixed.
- **Backup, signing-key, and rollback verification:** Dual-dialect contract tests (`tests/contracts/pds-trust-rotation-and-guards.test.mjs`, in the `registry` database domain) and PLC rotation CLI tests (`tests/contracts/plc-key-rotation-cli.test.mjs`) verify `"trust"` successor revisions, `AuthorityIdentityConflict`, SQLite startup integrity checks, `scripts/authority-backup.mjs`, and `scripts/rotate-plc-keys.mjs` natively on SQLite and PostgreSQL. For full operator backup, restore, key-rotation, and rollback procedures, see [Backup, restore, signing keys, and rollback](backup-and-recovery.md).
- **Process-crash and deployment drills:** `process-crash` runs `before-pds` with the 120-second default lease (150-second recovery bound) and `after-pds` with `OPERATION_LEASE_MS=15000` (45-second bound), under 360-second browser and 420-second controller deadlines. `database-contracts`, `database-profile`, and `resilience-profiles` prove bounded single-node and two-node recovery (see [Database configuration](database.md) and [Deployment lifecycle](deployment-profiles.md)), not full off-site disaster recovery or zero-downtime key overlap.
- **Final candidate validation:** run `TMPDIR="$HOME/temp/tmp" KEEP_FAILED_SANDBOX=1 ./tests/local.sh fresh`. Report runs in PR checks, comments, or handoffs with source revision, exact command, versions, results, and unrun groups, retaining failed attempts and keeping raw logs/screenshots in ignored `tests/artifacts/`. Keep operator-visible release notes in [Changesets](../RELEASING.md).

### Internal operator custody observation

To refresh one DID's public custody evidence inside an owned sandbox (no HTTP route exists), set the sandbox variables and target DID in your shell (because `tests/local.sh` exports them only to its own subprocesses), then rebuild and run inside the `entryway` container:

```sh
DOCKER_CONTEXT="${ENTRYWAY_DOCKER_CONTEXT:-rootless}"
SANDBOX_CHECKOUT="${SANDBOX_CHECKOUT:-$PWD/tests/.runtime/atmosphereinabox}"
SANDBOX_PROJECT="${SANDBOX_PROJECT:-hypercerts-entryway}"
DID="did:plc:<target-did>"
docker --context "$DOCKER_CONTEXT" compose -f "$SANDBOX_CHECKOUT/compose.yaml" -p "$SANDBOX_PROJECT" build entryway
docker --context "$DOCKER_CONTEXT" compose -f "$SANDBOX_CHECKOUT/compose.yaml" -p "$SANDBOX_PROJECT" run --rm --no-deps entryway \
  node tests/support/refresh-custody-observation.mjs "$DID"
```

Container access is the operator privilege boundary. The script takes one PLC DID, prints only DID, observation ID, and head CID, uses `custody-observe` admission (rejecting conflicting pending work without clearing uncertain attempts), and records public authority for departed DIDs without restoring login or mutating accounts.

### Bounded public PLC qualification

After `up`, set the sandbox variables in your shell, rebuild the `browser` image, and run the opt-in public PLC identity qualification test against the standalone sandbox PDS (`pds3`):

```sh
DOCKER_CONTEXT="${ENTRYWAY_DOCKER_CONTEXT:-rootless}"
SANDBOX_CHECKOUT="${SANDBOX_CHECKOUT:-$PWD/tests/.runtime/atmosphereinabox}"
SANDBOX_PROJECT="${SANDBOX_PROJECT:-hypercerts-entryway}"
docker --context "$DOCKER_CONTEXT" compose -f "$SANDBOX_CHECKOUT/compose.yaml" -p "$SANDBOX_PROJECT" build browser
docker --context "$DOCKER_CONTEXT" compose -f "$SANDBOX_CHECKOUT/compose.yaml" -p "$SANDBOX_PROJECT" run --rm --no-deps \
  -e PUBLIC_PLC_QUALIFICATION=1 \
  -e PUBLIC_PLC_DESTINATION=https://pds3.atmosbox.test \
  browser node --test tests/contracts/public-plc-qualification.test.mjs
```

This creates a source via browser signup and Mailpit, adds a user key via public PLC signing, prepares `pds3` with a method-bound service token and distinct destination email, submits recommendations without former-host authority, and checks exact CID/keys and old-signer rejection without SQL or private fixtures. It qualifies bounded PLC identity handoff only, not repository transfer or activation.

### Independent recovery and operator offline recovery

Run the offline PLC recovery helper unit tests natively on Node.js 26 (also included in `npm run test:transfer-helpers`):

```sh
node --test tests/support/independent-recovery.test.mjs
```

Run the live Atmosphere in a Box recovery acceptance drill (defaults to rootless Docker and honors `ENTRYWAY_DOCKER_CONTEXT`):

```sh
bash tests/support/run-independent-recovery.sh
```

The script creates a disposable project (`hypercerts-entryway-recovery-<timestamp>-<pid>`) so it never touches another worker's sandbox. It generates an ephemeral operator offline recovery key inside a private mode-`0700` drill directory. Entryway receives only the public `PLC_RECOVERY_KEY_DID`, and the harness verifies that no private key enters Entryway's environment or mounts.

The following table summarizes the five scenarios in `tests/contracts/independent-recovery-live.test.mjs` across `plc.atmosbox.test`, `pds3.atmosbox.test`, and Entryway.

| Scenario | Phase | Verified outcome |
| --- | --- | --- |
| Recovery-key addition | `setup` | Account A adds a user key at index 0 via public XRPC (`requestPlcOperationSignature`, `signPlcOperation`, `submitPlcOperation`). Account B registers with `recoveryKey` (`[user, offline, hot]`), and Account C registers without one (`[offline, hot]`). |
| Entryway unavailable | `entryway-stopped`, `after-restart` | Account A's user key moves the DID to `pds3` with new keys and zero former managed keys while Entryway is stopped. After restart, both Entryway (`InvalidPlcOperation`) and `plc.atmosbox.test` reject Entryway's hot key. |
| Entryway refusing | `after-restart` | Without calling `signPlcOperation`, Account B's user key nullifies a competing hot-key operation and moves the DID to `pds3`. PLC rejects both Entryway's hot key and the lower-priority operator offline key. |
| Operator offline recovery | `entryway-stopped`, `after-restart` | While Entryway is stopped, the drill-held offline key recovers Account C (`[offline, hot]`), and PLC rejects Entryway's hot key after restart. The report notes that accounts without a user key cannot resist a refusing operator or recover unbacked-up source data. |
| Spaces backup recovery & boundary | `setup`, `entryway-stopped`, `after-restart` | Account D registers with a user recovery key, seeds authority and member Spaces, exports external STAR/blob backups, and writes one post-backup Space record. While Entryway is stopped, Account D recovers onto `pds3` with `#atproto_kem` installed, restores exported Spaces, proves the unexported post-backup write is absent, and rejects Entryway's hot key after restart. |

The drill writes evidence under `tests/artifacts/hypercerts-entryway-recovery-<run>/` or `ACCEPTANCE_REPORT_DIR`. It archives `prepare.log`, `up.log`, `entryway-configure-offline-did.log`, `phase-{setup,entryway-stopped,after-restart}.log`, and a sanitized `independent-recovery-report.json`. The report excludes private keys, passwords, OTP codes, and JWTs, recording only public DIDs, public keys, CIDs, nullification status, and `PASS` verdicts.

The script removes ephemeral private drill keys and the disposable sandbox on exit. Recovery proves DID control only. For unsupported-account conditions and missing-data boundaries, see [Recovery without Entryway and data-availability limits](data-custody.md#recovery-without-entryway-and-data-availability-limits).

## Diagnostic suites

The following local-only diagnostics are excluded from `fresh`, `all`, and CI. Both require rootless Docker (`DOCKER_CONTEXT=rootless`) and refuse `CI`, `GITHUB_ACTIONS`, `DOCKER_HOST`, or non-rootless contexts.

### Outward no-move preflight

The outward preflight drives the pinned PDS MOOver fork UI (commit recorded in [Outward preflight fork pin](reuse-assessment.md#outward-preflight-fork-pin)) from an Entryway sign-in through the move wizard's review screen on the managed platform (its answers were recorded on `0.6.0`; the Spaces answers were re-recorded for the recorded release), inspecting every page request without pressing the signing control.

Run a preflight from a clean committed checkout:

1. Prepare a disposable project (`PROJECT` must match `hypercerts-entryway-tech690-departure-<12 to 32 lowercase letters or digits>`, and `SHA` is the full 40-character `HEAD`):

   ```sh
   bash tests/support/prepare-outgoing-moover.sh PROJECT SHA
   ```

   Preparation archives the snapshot, runs `prepare` and `up`, builds the pinned fork image, starts `tests/support/outgoing-moover.compose.yaml` (pointing Entryway's browser-client metadata URL at the fork and pointing the fork's resolver and PLC directory at the sandbox), starts a 3600-second idle browser runner, and writes `tests/.runtime/PROJECT-preparation/fingerprint.json`.

2. Dispatch the preflight once while the idle runner has at least 1020 seconds remaining (900-second timeout plus 120-second margin):

   ```sh
   node tests/support/run-outgoing-moover-preflight.mjs tests/.runtime/PROJECT PROJECT
   ```

   The launcher re-verifies the fingerprint, bound file digests, and relative import closure before running Playwright. Refusals print `outgoing-preflight dispatch=refused reason=<word>` (`environment`, `sandbox`, `inspection`, `fingerprint`, `files`, `lifetime`, `envelope`, or `review`). Do not retry inside the same prepared project.

3. Tear down the project manually afterward, removing its containers, volumes, images, and `tests/.runtime/PROJECT*` paths and verifying nothing remains.

#### Reading preflight receipts

The launcher emits closed-vocabulary receipts only (no URLs, bodies, or tokens). The following table defines each receipt line:

| Receipt line | Meaning |
| --- | --- |
| `outgoing-preflight stage=<stage> status=<status>` | Per-stage result (`passed`, `failed`, `blocked`, `unexercised`, `pending`) |
| `outgoing-preflight failed-step=<stage>:<step>` | Static step token where a stage failed |
| `outgoing-preflight count=<name> n=<integer>` | Request or response count |
| `outgoing-preflight scope=<full or diagnostic> missing=<stages or none>` | `full` only when every stage of the variant passed |
| `outgoing-preflight receipt-set=complete` or `incomplete` | Complete scope and per-stage receipt agreement |
| `outgoing-preflight runner-exit=<n>` | Playwright exit status |
| `outgoing-preflight verdict=<token>` or `verdict=none reason=<word>` | Matched pattern token or first failed rule |

The launcher exits `0` only when `runner-exit=0`, `receipt-set=complete`, `scope=full`, no `failed-step` appears, and all pattern rules in `tests/support/outgoing-moover-preflight.mjs` (`preflightPatterns`) pass:

- **Main run (`verdict=a0-main-pass`):** Requires all 8 stages (`strict-local-services`, `fixture-signup`, `public-identity-baseline`, `fork-oauth-signin`, `wizard-presign-staging`, `canonical-head-unchanged`, `fork-resume`, `natural-token-refresh`) to pass after the 5-minute + 30-second refresh idle. Count rules: `par-requests` and `par-responded` = 2; `par-201`, `par-400`, `code-grants`, `refresh-grants`, and `spaces-target-posts` = 1; `token-nonce-challenges` <= 1; `loads-with-session` >= 1 (3 in the normal run); `pds-nonce-challenges` <= `loads-with-session`; `plc-reads` >= 2; `spaces-managed-posts` and `spaces-managed-reads` = `loads-with-session`; `foreign-responded`, `move-writes`, `unexpected-writes`, `plc-other`, and `xrpc-unlisted` = 0 (`foreign-attempts` is informational).
- **Control run (`--variant control`, `verdict=a0-control-pass`):** Pass `--variant control` to both preparation and dispatch so preparation layers `tests/support/outgoing-moover-control.compose.yaml` (pointing the fork's handle resolver and PLC directory at the sandbox Mailpit origin) and records the control fingerprint:

  ```sh
  bash tests/support/prepare-outgoing-moover.sh PROJECT SHA --variant control
  node tests/support/run-outgoing-moover-preflight.mjs tests/.runtime/PROJECT PROJECT --variant control
  ```

  This confirms no fallback to production origins (Cloudflare DoH, `public.api.bsky.app`, `bsky.social`, `plc.directory`) and requires all 6 stages (`strict-local-services`, `fixture-signup`, `public-identity-baseline`, `control-resolver-refused`, `control-directory-refused`, `canonical-head-unchanged`) to pass with zero `par-requests`, `code-grants`, `production-resolver-attempts`, `production-directory-attempts`, `sandbox-plc-reads-from-fork`, and zero-bucket counts.

#### Recorder admission and scope limits

Requests are classified on arrival from `forkSurface` in `tests/support/outgoing-moover-fork-surface.mjs` (re-derive whenever the fork pin changes). Fixed unrouted foreign page assets are ignored only if unanswered; unexpected foreign responses, non-GET XRPC, unallowlisted issuer writes, and extra PLC reads fail closed.

The managed platform answers the fork's Spaces read, so the fork moves on to the server step by itself. Should it show its Spaces notice instead, the driver clicks `#continue-without-spaces` (never `#spaces-sign-in-again`) and the run fails at the read below. Only three exact Spaces probes are admitted per session-holding document load:

- One `POST com.atproto.space.authorizeSpaceSync` (`{}`) to the managed origin returning 400.
- One logical `GET com.atproto.space.listSpaces?limit=1` to the managed origin returning 200 and no Spaces (optionally preceded by one 401 `use_dpop_nonce`; a 403 fails the run). The read must carry the source session with its DPoP proof, and the sign-in must have been granted `space:*?authority=*&action=read_self`, or the run fails: the managed PDS must not list Spaces without it.
- One unauthenticated `POST authorizeSpaceSync` (`{}`) to the destination origin once the destination URL settles, returning 400 `InvalidRequest`.

For the full outward departure journey (`tests/browser/outgoing-moover-journey.spec.mjs`), `OUTGOING_MOOVER_SPACES_MODE` selects the Space fixture and traffic admission profile: `no-spaces` (default) enforces the strict zero-Spaces control, while `with-spaces` seeds an authority Space and a member Space with Space-only blobs and verifies destination `pds3` Space inventories and `#atproto_kem` cutover.

A passing preflight proves only sign-in, wizard staging, and token refresh on the tested head (a later head invalidates the pass if any bound file in `outgoing-moover-preflight.mjs`, `run-outgoing-moover.mjs`, `src/`, manifests, Dockerfiles, stack templates, `tests/local.sh`, or pins changed). It does not run any move step, Spaces departure, `outgoing-moover-journey.spec.mjs`, or production defaults (`a2Risks` in the surface table). Offline unit coverage for the preflight harness lives in `npm run test:transfer-helpers` (`outward-sandbox.test.mjs`, `outgoing-moover*.test.mjs`, `prepare-outgoing-moover.test.mjs`, `run-outgoing-moover-preflight.test.mjs`).

### Departure facts: snapshot, restore and parallel legs (diagnostic)

This diagnostic builds one pre-probe state, captures and restores it once in place, and runs three probe legs (`A`, `B`, `X`) in parallel to record how the recorded PDS image and Entryway answer named calls. It does not close any acceptance criterion. Live runs invoke `tests/support/departure-facts-build.mjs` and `tests/support/departure-facts-leg.mjs` by default; the stub slots under `tests/support/departure-facts-stubs/` run only when `DEPARTURE_FACTS_SLOT_STUB=1` is set in native tests.

Run from a frozen, clean, detached worktree with rootless Docker and no concurrent AiaB project creation:

```sh
./tests/local.sh departure-facts
```

The launcher allocates one project and a mode-`0700` run directory under `tests/.runtime/departure-facts-*` with an owner manifest, then runs seven phases in order (printing `departure-facts phase=<name> status=started` before each):

1. **`build`:** runs `tests/browser/departure-facts.spec.mjs` (`DEPARTURE_FACTS=1`) in the browser image to produce the pre-probe state, facts, and private sidecar.
2. **`capture`:** stops every container without removing it (preserving network, subnet, and registry trust), archives labelled volumes via a one-shot helper container, and archives `state/` and `compose.yaml` with a fixed-token manifest.
3. **`restore`:** verifies network, `state/`, and archive digests against the manifest, restores each volume in place, and runs `./tests/local.sh up` (failing if `registry-targets=updated` or `REGISTRY_TARGETS_CHANGED` appears, or if `registry-targets=unchanged`, `activated=false`, and all hosts enabled are missing).
4. **`gate`:** checks worktree head/cleanliness, container images (allowing `rebuilt` local worktree images, failing on changed PDS/PLC/DB images), DID facts, account stages, and clock sanity.
5. **`legs`:** runs legs `A`, `B`, and `X` concurrently in `tests/support/departure-facts-run.mjs` as separate process groups; any failed leg produces a nonzero exit without cancelling the others.
6. **`receipts`:** writes `departure-facts-restore-gate.txt` (the archive-and-restore boundary disclosures, post-restore credential disclosures, and bundle digest tokens) and merges traced step and difference tables (`tests/support/helpers/departure-facts-steps.mjs`) into `receipts/receipt.md`.
7. **`teardown`:** runs scoped `down --volumes --remove-orphans` and confirms no container, volume, network, image tag, helper container, or secret-bearing bundle remains.

Signals stop the legs and still run teardown. The only exception is an owner-guard rejection (`tests/support/departure-facts-owner-guard.mjs`), which leaves the run directory untouched because ownership can no longer be proved.

#### Holding a failed bundle and running the one-time spare

To preserve a failed run for read-only root-cause inspection, start with `DEPARTURE_FACTS_HOLD_BUNDLE=1` (prints `Held bundle for root-cause pass: <directory>`). Always clean up afterward with `./tests/local.sh departure-facts-release <directory>`, which removes the project and directory and prints `bundle=absent`.

When a held run failed from a harness defect and a root-cause record exists, an operator may invoke the one-time spare once (start the initial run with `DEPARTURE_FACTS_HOLD_BUNDLE=1`, or no spare is possible):

```sh
DEPARTURE_FACTS_SPARE_HEAD=<40-hex head> \
DEPARTURE_FACTS_SPARE_ROOT_CAUSE=<record slug> \
  ./tests/local.sh departure-facts-spare <directory>
```

Spare execution rules:

- **Default `restore` mode:** Re-restores the sealed bundle once in the held project, runs the gate, legs, and receipts under `<report>/spare/`, and tears down (or holds again if `DEPARTURE_FACTS_HOLD_BUNDLE=1` is set on failure; release with `departure-facts-release`). Never builds, captures, or creates a project. Refuses (with a fixed code, before consuming the spare) an unheld, incomplete, or unsealed bundle, a moved project, an already-used spare, a mismatched head, a dirty tree or edits outside `tests/support/spare-may-differ.json`, a missing root-cause slug, a changed image, or edits to build-only files.
- **Capture-completing mode (`DEPARTURE_FACTS_SPARE_MODE=capture`):** When the capture step itself failed from a harness defect, the same single spare may instead complete the capture (`restore` is the default; any other value fails as `MODE`). Capture mode requires the pre-capture anchor (`pre-capture.json`) written by the main attempt's stop and a stopped, unstarted, unmoved project. It redoes capture from the start with read-only archive mounts, parks the failed attempt's partial output under `bundle/failed-capture/`, seals the result as completed by the spare, and runs restore, gate, and legs; at a spare head that differs from the allocation head the gate prints `head=spare` (at the allocation head it prints `head=same`) and measures the 24-hour bound from the stop. It refuses (before consuming the spare) a missing or foreign anchor, any existing seal (a valid main seal requires `restore` mode), a running/restarted/changed container, a moved project, changed build outputs or images, and a stop time in the future or over 24 hours old.
- **Single-use and escalation limits:** `spare.json` consumes the same single spare in either mode, and any later failure returns to the owner. A stop that failed and left containers running is not admitted, and neither is a seal that does not verify: both return to the owner. Any repair touching `departure-facts-transport.mjs` or `departure-facts-departure.mjs` must document in the root-cause record why the spare's observation stays unaffected. If the bundle's content itself is wrong, no spare is run because a rebuild is required.

The phase runner is `tests/support/run-departure-facts.sh`, snapshot/gate logic lives in `tests/support/departure-facts-snapshot.mjs`, and stubbed Docker lifecycle tests live in `tests/support/departure-facts-lifecycle.test.mjs` (run in `npm run test:transfer-helpers`). List the build suite natively with `DEPARTURE_FACTS=1 npx --no-install playwright test --config tests/playwright.config.mjs --list`.

# Testing Entryway

## Boundaries and prerequisites

Use Docker Compose v2, Node.js 24, Deno 2.8.3, Python 3, Git, Bash and `flock` on
the host for live integration tests. The operator CLI unit contract
(`pds-registry-cli.test.mjs`) also needs `openssl` on `PATH` to make a throwaway loopback
certificate and skips with that reason when it is absent. The registry transport
tests (`npm run test:registry-transport`) make the same kind of certificate and
fail without `openssl`; the hosted CI runner has it. Contributors run dependency installs, format,
lint, syntax, typecheck, build, unit, schema and architecture checks natively with
Node 24. Only live integration/E2E requiring PDS, Entryway or other services uses
AiaB containers, with Playwright 1.58.2. Do not start live application servers on
the host. Native check commands appear in the development section below.

`tests/atmosphere/` owns installation scripts, stack templates, examples and
provenance. It prepares a disposable Atmosphere in a Box checkout pinned to
`79ece7b6a381195cc9d9db51befae1d98f497531`, following the sibling ePDS harness
pattern. The reference manifest is `tests/sandbox.json`. The runtime is generated;
it is not vendored upstream source and must remain untracked. Consumer stack
installation and application runtime are separate phases.

`fresh` runs five groups in parallel, each in its own disposable sandbox:
`journeys` (browser, contracts, resilience), `migration` (external migration and
interop profile), `incoming` (public incoming journey, then its failure and restart cases), `registry` (node placement, mode change and credential rotation; see
[registry gates](#registry-gates)) and `faults` (PLC recovery, process crash, managed recovery,
authority drills). Steps within a group stay sequential: contracts and resilience
read accounts and sessions created by the browser suite, and fault steps stop
shared containers. Expect roughly five sandboxes' worth of CPU and memory.

Each group creates a unique `hypercerts-entryway-<timestamp>-<pid>-<group>` project in a
temporary checkout, uses `--subnet auto` and validates `sandbox access --json`
as a connection projection. Its cleanup targets that exact project and volumes,
then removes its temporary checkout. It does not change host DNS/trust or stop
other projects. Failed state is retained when explicitly requested, or when scoped cleanup itself
fails so the remaining project can be inspected.

Every sandbox bootstraps and enrolls a registry before any journey.
`./tests/local.sh up` ends with `registry-enroll`: it stages, checks, attests and
associates both sandbox PDSs through `scripts/pds-registry.mjs`, activates the
registry and enables both hosts before returning. Start no journey before it.
`up` also records the PLC container's resolved image (AiaB runs it unpinned) as a
`sandbox-plc-image` receipt line and `sandbox-plc-image.txt` under the artifacts directory.
Every live CI job (`integration`, `registry`, `incoming`, `database (<domain>)` and
`profiles (<profile>)`) and every local run uses it; there is no selector. The
lifecycle test (`npm run test:ci-lifecycle`) pins the order: `prepare` before `up`,
`up` (which ends with `registry-enroll`) before every other target in the
`fresh-group` block and in each live CI job, and the delegated prepare, up,
exercise order of the resilience profile runner.
Harness code that opens the live authority database goes through
`tests/support/sandbox-registry.mjs`. The
sandbox stack sets `ENTRYWAY_TEST_CLIENT=1` so the registry-serving Entryway
hosts the synthetic OAuth test client for the associated hosts; it is sandbox
test machinery, never deployment configuration.

## Commands

Run these from the repository root. `npm run test:e2e:atmosphere` is an optional
alias for `./tests/local.sh fresh`; this host command only starts shell orchestration
and requires no host dependency install:

| Command                                        | Purpose and precondition                                                                                                                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./tests/local.sh fresh`                       | Repeatable full run as five parallel disposable groups; cleanup follows success/failure                                                                                                                                                   |
| `./tests/local.sh fresh-group <steps>`         | Run the named steps in order in one disposable project, for example `fresh-group browser contracts`                                                                                                                                       |
| `./tests/local.sh prepare`                     | Install sandbox CLI dependencies and create/check project configuration                                                                                                                                                                   |
| `./tests/local.sh up`                          | Build/start the sandbox and build test/browser images after prepare; `TEST_IMAGES=test` skips the browser image                                                                                                                           |
| `./tests/local.sh status`                      | Inspect this project's services after prepare                                                                                                                                                                                             |
| `./tests/local.sh database-contracts`          | Run both database contract dialects, then the separate PostgreSQL login/restart/restore profile; see [database configuration](database.md)                                                                                                |
| `./tests/local.sh database-profile`            | Run the one-node PostgreSQL application profile in its own fresh project                                                                                                                                                                  |
| `./tests/local.sh resilience-profiles`         | Run all three fresh deployment profiles and require complete bounded receipts; see [profile contract](deployment-profiles.md)                                                                                                             |
| `./tests/local.sh contracts`                   | Run imported contract scenarios in the test container after up                                                                                                                                                                            |
| `./tests/local.sh browser`                     | Run browser scenarios after up                                                                                                                                                                                                            |
| `./tests/local.sh incoming-public-mechanisms`  | Bounded stock public-mechanism contract test after up: standalone signup, Mailpit, PLC signing, inactive destination and reservation; offline checks plus live-gated cases, not a migration qualification                                 |
| `./tests/local.sh incoming-public-journey`     | The public incoming journey in one blob-bearing shape after up, with post-move sign-in and OAuth; runs on every PR; see below                                                                                                             |
| `./tests/local.sh incoming-public-shapes`      | The same journey for empty, blob-free, blob-bearing and multi-collection repositories after up; run by hand, not in CI; see below                                                                                                         |
| `./tests/local.sh incoming-public-failures`    | Public incoming failure cases after up, then a restart of Entryway between two admitted steps of a separate move; see below                                                                                                               |
| `./tests/local.sh incoming-two-node`           | The public incoming journey on the two-node PostgreSQL profile, once per node order; run it as `fresh-group incoming-two-node`. One-off evidence, not a CI gate; see below                                                                |
| `./tests/local.sh registry-placement`          | Node placement on a registry-enrolled sandbox after up: configured order, drained host, stopped preferred host, ineligible requested host. Per-PR CI job `registry`; see [registry gates](#registry-gates)                                |
| `./tests/local.sh registry-mode-change`        | A real mode change of `pds1` on stock hosts, stock to staged and back, with the refusal and old-offer cases. Per-PR CI job `registry`; see [registry gates](#registry-gates)                                                              |
| `./tests/local.sh registry-rotation`           | Outbound, inbound and keyring rotation of an associated host. Last step of CI job `registry`; see [registry gates](#registry-gates)                                                                                                       |
| `./tests/local.sh registry-placement-two-node` | Concurrent placement and a drain race on the two-node PostgreSQL profile; run `fresh-group registry-placement-two-node`. Local acceptance, not a CI gate; see [registry gates](#registry-gates)                                           |
| `./tests/local.sh registry-drain`              | Drain `pds1` to `pds2`, restart Entryway, then retire it after the retention release; run `fresh-group registry-drain`. Local and release acceptance, not a CI gate; see [registry gates](#registry-gates)                                |
| `./tests/local.sh registry-drain-cancel`       | A stopped source, `drain-cancel`, `enable` and a second run; run `fresh-group registry-drain-cancel`. Local and release acceptance, not a CI gate; see [registry gates](#registry-gates)                                                  |
| `./tests/local.sh incoming-mode-change`        | A real mode change of `pds1` in both directions with a staged migration claimed under the staged mode, across an Entryway restart, on the pinned capability build. Local acceptance, not a CI gate; see [registry gates](#registry-gates) |
| `./tests/local.sh cross-entry-incoming-first`  | Pending incoming arrival followed by managed console refusal on the other node; run as `fresh-group cross-entry-incoming-first`. One-off evidence, not a CI gate; see below                                                               |
| `./tests/local.sh cross-entry-managed-first`   | Held managed migration followed by incoming refusal on the other node; run as `fresh-group cross-entry-managed-first`. One-off evidence, not a CI gate; see below                                                                         |
| `./tests/local.sh transfer-history`            | Fresh stock-PDS managed moves A→B→C (empty and populated) and A→B→A (populated retained-host return), then restart and read back the results; see below.                                                                                  |
| `./tests/local.sh account-lifecycle-two-node`  | Cross-node grant revocation and access-token expiry on PostgreSQL; run `fresh-group account-lifecycle-two-node`. One-off evidence, not a CI gate; see below                                                                               |
| `./tests/local.sh incoming-goat-journey`       | Second incoming client after up: the public goat CLI, patched to the Entryway incoming contract, migrates a fresh stock source account; see below                                                                                         |
| `./tests/local.sh incoming-moover-journey`     | Third incoming client after up: a fork of the PDS MOOver web UI carrying the unmerged Entryway mode, driven in Chromium through the sandbox CORS ingress, migrates a fresh stock source account; see below                                |
| `./tests/local.sh migration`                   | Fresh synthetic external-source migration, including two Entryway restarts                                                                                                                                                                |
| `./tests/local.sh migration-resume`            | Resume a reviewed interrupted fixture; inspect state before using                                                                                                                                                                         |
| `./tests/local.sh reverify`                    | Check an already completed migration fixture                                                                                                                                                                                              |
| `./tests/local.sh resilience`                  | Disruptive outage/restart checks after other suites finish; run alone                                                                                                                                                                     |
| `./tests/local.sh all`                         | Prepare, up, browser, contracts, migration, profile, PLC recovery, crash, managed recovery, authority drills, resilience; requires fresh fixture                                                                                          |
| `./tests/local.sh interop-profile`             | Raw product profile; exit 2 retains inherited missing moderation requirement                                                                                                                                                              |
| `./tests/local.sh plc-recovery`                | Five named synthetic PLC/cache recovery cases in the selected project                                                                                                                                                                     |
| `./tests/local.sh process-crash`               | Two actual SIGKILL boundaries, exit 137 and post-recovery PDS writes; before-pds waits out the default 120 s lease, after-pds uses `OPERATION_LEASE_MS=15000`                                                                             |
| `./tests/local.sh managed-recovery`            | Two real managed-migration modes: consumed successful response and rejected request followed by observe-to-retry authorization; pending/reload UI and preserved record/blob/session/PDS-write assertions                                  |
| `./tests/local.sh authority-drills`            | Fresh two-PDS identities, bounded backup/restore and issuer/fleet/restored key checks                                                                                                                                                     |
| `./tests/local.sh down`                        | Stop this project; retain volumes and state                                                                                                                                                                                               |

For the optional persistent commands, the default generated checkout is
`tests/.runtime/atmosphereinabox`. `down` retains state; it does not reset fixtures.
Repeated migration on completed state is not equivalent to a fresh migration test.
The migration and resilience commands share a lock to avoid concurrent fixture
mutation. Resilience deliberately stops Entryway and restarts sandbox services;
it requires the browser/client fixture and core services from earlier suites, with
no other test containers active. It retains volumes and attempts service restoration.
Review `resilience.json` and per-phase reports if interrupted. See
[`tests/flows/resilience.md`](../tests/flows/resilience.md) for the sequence.

| Environment variable    | Meaning                                               |
| ----------------------- | ----------------------------------------------------- |
| `KEEP_FAILED_SANDBOX=1` | Keep a failed disposable run for investigation        |
| `SANDBOX_CHECKOUT`      | Explicit runtime checkout location for controlled use |
| `SANDBOX_PROJECT`       | Explicit owned project name                           |
| `ACCEPTANCE_REPORT_DIR` | Report directory override                             |

For operators running browser scenarios or the public-mechanism qualification phase,
the controller refreshes and validates sandbox access and writes a private allowlisted
`incoming-access.json` in the owned sandbox. It mounts that file read-only at
`/run/incoming-access.json` in the browser container and sets `INCOMING_ACCESS_PATH`.
The qualification phase additionally sets `INCOMING_PROJECT`; ordinary browser runs
do not. `all` and `fresh` inherit the projection through the browser phase; they do
not run the qualification phase.

`incoming-public-mechanisms` runs the contract test directly in the browser container
with `node --test`, not a Playwright spec:

```sh
./tests/local.sh incoming-public-mechanisms
```

After `up`, that one command runs every case in
`tests/contracts/incoming-public-mechanisms.test.mjs`. The live cases create a unique
account on the standalone PDS, request a PLC confirmation through its public API,
read its recipient-bound message from Mailpit, use the token for public signing, and
observe the inactive destination and reservation behavior. The controller applies the
repository-owned SMTP overlay to pds3 after startup.

For contributors validating this phase, offline request-boundary checks and
live-gated stock-mechanism cases are separate evidence. A live-gated test may add
subcases, so report the executed runner's counts rather than treating a historical
count as a qualification. Negative controls alone do not prove a complete migration.

`tests/local.sh incoming-public-mechanisms` always exports
`INCOMING_PUBLIC_MECHANISMS=1` for the container, so unsetting the variable does not
turn that command into an offline run. To run only the offline cases natively, use:

```sh
env -u INCOMING_PUBLIC_MECHANISMS -u INCOMING_ACCESS_PATH node --test \
  tests/contracts/incoming-public-mechanisms.test.mjs
```

That run skips the three live-gated tests; those skips are not qualification.
It exercises the offline subset only. Report counts and sandbox outcomes in the PR
or handoff, not in this document.

The offline cases cover the managed request boundary and phase budgets. They do not
prove any public behavior: this contract test consumes stock PDS APIs, not Entryway
handlers. Entryway's own incoming routes are exercised by the public journey below.

The preflight verifies the signed PLC operation against the source's observed
rotation keys. The [contract gates](incoming-migration.md#contract-qualification-gates-for-implementers)
record accepted C1–C5 design contracts, including the C4 client-managed decision
accepted on 2026-11-11. The client owns transfer, checks its chosen transferred
state and chooses when to request activation; Entryway does not certify a final
source snapshot, exhaustive inventories or a global verification-to-activation
write barrier. Counts, zero missing blobs and client intent do not replace source
ownership proof. The incoming routes, tracked credentials and guarded activation are
mounted; full public runtime qualification is a separate gate that a passing unit
suite does not establish.

### Fresh staged migration

For operators checking staged restart continuity, `./tests/local.sh incoming-before-signed-submit`
and `./tests/local.sh incoming-after-signed-publication` each use an isolated
sandbox. They compare the saved owner, booking, destination and digest-only key
and journal projections around the restart. The latter loses a browser-client
reply after Entryway has acknowledged publication; it is not an upstream
uncertain-write drill.

Run `./tests/local.sh incoming-late-cutover` to create and remove a disposable project. Its first managed PDS is the recorded reference image plus the committed port of #5831 (`tests/support/pds-stage`). The standalone source runs the normal sandbox image. The browser verifies the destination email and uses the public Entryway and PDS endpoints to migrate two new accounts. Both check the source DID and PLC history during import, a source write caught up by revision, the single final migration operation, destination sign-in and write, and source deactivation. One account changes its handle at the source, reapproves the new PLC head, and retires its source keys through Entryway. The other submits through the destination PDS and keeps its original keys. A separate signup checks ordinary registration on the same PDS. Enrollment leaves `pds1` stock; the run then moves it to staged mode with a real successor (`stage-successor`, a PDS restart, `check` and `promote` with `modeDeclared`), so the promotion reports a `mode` change. The phase log is under `tests/artifacts/`.

### Registry gates

The registry job and the local acceptance runs below exercise the registry on an
enrolled sandbox: `up` has already staged, checked, attested, associated and
enabled both hosts. Their audience is a contributor changing placement, mode
change or credential rotation, who needs to know what each target proves, which
run on every pull request and which do not.

Per pull request, in CI job `registry` (one sandbox; `prepare`, `up`, then the
three steps in this order, rotation last because it rewrites sandbox secrets):

- `registry-placement` (step "Placement order, drain, health and requested
  host"): phases `accounts`, `drained`, `unhealthy` and `recovered`. An implicit
  XRPC signup (the browser form always sends a host) lands on the first host in
  configured order; an explicit second-host signup lands there and its console
  deletion removes the repository. With the first host drained, or stopped and
  therefore unhealthy, an implicit signup lands on the second host and a request
  for the ineligible host is refused with `PdsLifecycleIneligible` and no
  account, never redirected. After the host returns, with no operator command,
  placement uses it again.
- `registry-mode-change` (step "Mode change mechanics"): `pds1` moves from stock to
  staged and back with real successors: stage, restart `pds1`, check, promote
  with the operator's declaration, restart Entryway. The stage is refused with
  `PdsModeChangeBlocked` while a claimed stock arrival is unfinished and
  succeeds once it finishes. After each change the earlier unclaimed offer is
  refused with `ArrivalDestinationChanged` (a stock offer on a validly signed
  handoff, a staged offer on a valid `createAccount`), with the PLC head
  unchanged and no destination repository, and a fresh stock arrival is
  prepared, claimed and completed. CI uses stock hosts and never runs a staged
  claim. The reference PDS reads no mode flag, so the mode is Entryway's
  registry declaration only: the PDS restart applies no setting and the
  promotion is logged as `fixture-declaration=configurationApplied`.
- `registry-rotation` (step "Credential rotation"): the outbound admin password
  and the inbound callback token of `pds2` (each staged, applied on the PDS,
  restarted, checked and promoted, without re-enrolling it) and Entryway's
  registry keyring (add the new key, restart Entryway, rewrap, retire the old
  key, restart again with `/_readyz` checked). The inbound rotation proves
  Entryway's stored verifier only (the reference PDS never sends the token): the
  probe covers every revision of the host (staged, promoted and after
  `revoke-callback`, which revokes the token on every revision), and the log
  says so. The keyring decrypt check covers `pds1` and `pds2`.

Local acceptance, not CI gates (run one at a time, each alone in its own group,
with its own `SANDBOX_PROJECT`):

- `./tests/local.sh fresh-group registry-placement-two-node`: on the two-node
  PostgreSQL profile (exported by `fresh-group`, as for `incoming-two-node`),
  six verified signups on both nodes at once, mixing implicit and explicit
  hosts, each yield one account and one dispatched reservation on its host; a
  drain issued on one node while the other places six signups leaves only
  consistent outcomes (success on one host, or `PdsLifecycleIneligible` with no
  repository). Every request is pinned to a node and checked against the
  ingress receipts. Whether the drain lands before, among or after the
  signups varies by run, and every outcome is accepted if consistent. Stale
  health is not a live case: it is the two-connection contract `every node
refuses a host whose health row is stale`, run with
  `DATABASE_DOMAIN=registry ./tests/local.sh fresh-group database-contracts`.
- `./tests/local.sh incoming-mode-change`: on the pinned capability build (as
  `incoming-late-cutover`), `pds1` moves stock to staged and back as above while
  a staged migration is claimed under the staged mode. A mode change is refused
  while it is unfinished, Entryway restarts, and the arrival resumes under its
  saved staged contract and completes. A stale offer is refused after each
  change, and a fresh stock arrival and an implicit signup succeed after the
  change back.
- `./tests/local.sh fresh-group registry-drain` and
  `fresh-group registry-drain-cancel`: host drain and retirement on stock
  hosts, the [flow](../tests/flows/host-drain.md) with every step. Each is
  local and release acceptance only; the per-PR `registry` job does not run
  them. Each retires or cancels for good, so each runs alone in a project
  `fresh-group` creates for it and refuses any other (leave `SANDBOX_PROJECT`
  unset). Both run on single-node SQLite; for the two-node PostgreSQL profile
  export `DATABASE_BACKEND=postgresql DEPLOYMENT_MODE=multi-node
ENTRYWAY_PROFILE_NODE_COUNT=2
DATABASE_URL=postgresql://authority_owner@entryway-postgres/account_authority`
  first, as `fresh-group` does for the other two-node targets.
  - `registry-drain` proves that a drain moves every account of `pds1` to `pds2`
    and survives a restart of every Entryway node, and that retirement is
    refused until nothing remains. Six accounts on `pds1` each hold a record
    and a blob; a seventh on `pds2` must keep its repository revision and PLC
    head. A signup naming `pds1` is refused while it drains; `retire` is
    refused while the run is active (the run is read as active right after the
    refusal) and while retained copies remain. When the first account is
    complete the run id and the complete count are read, every node restarts,
    and the same run must still have had items open and finish with no
    command; a run that finished before the restart fails the phase. Each
    moved account signs in by email code, is served by `pds2` and gained
    exactly one PLC operation (counted). After `release-retention` the retire
    succeeds, a new signup lands on `pds2` and the moved accounts still sign
    in. The log also prints the time of one `drain-status` and one `show`
    with the run's item count, the read cost of a run's status.
  - `registry-drain-cancel` proves a stopped source and cancellation, in two
    runs. With `pds1` stopped once the first account is complete, the run
    reports `sourceReadable=false` and, over 70 seconds (two worker
    intervals), no item leaves `pending` (moves already admitted may finish or
    fail, uncounted); after `pds1` returns every item ends complete with no
    command. After `enable`, a second batch of six accounts is drained: `enable`
    is refused with `PdsDrainConflict` while the run is active, and the run is
    cancelled right after the first completion (at least one item must be
    cancelled, else the phase fails). Cancelled accounts stay on `pds1` and
    sign in there, moved ones sign in on `pds2`, `enable` succeeds, a new
    signup lands on `pds1`, and a new run moves the rest.
  - A worker pass moves one account every 30 seconds on each node, so with six
    accounts expect about fifteen minutes for `registry-drain` and about
    twenty-five for `registry-drain-cancel` after the sandbox is up (an
    estimate from the pace, not a measurement).

Native checks that belong with these gates: `npm run test:registry-transport`
runs three registry transport tests that need `openssl` (a pinned TLS target,
historical routing after a drain and restart, the stock incoming claim over
TLS); it runs once in the `checks` job after the build. The helper unit test
`tests/support/registry-admin.test.mjs` runs inside `test:incoming-helpers`.

### Incoming migration targets

Four `tests/local.sh` targets run incoming migration through Entryway's public
pages and XRPC routes with the repository's own public-endpoint client, against
an independent stock source PDS in Atmosphere in a Box. Each is described below,
with the [flow](../tests/flows/incoming-public-migration.md) giving every step.

- `incoming-public-journey` moves one fresh blob-bearing account. It checks the
  exact signed handoff on PLC before creation, the stock destination's refusal of
  three malformed CARs, the transferred records, values, CIDs and blob bytes,
  PLC and hosting agreement, recovery-key ordering, destination email-code
  sign-in, an independent browser OAuth client's DPoP write, refresh and
  revocation, a confidential client, and the deactivated source's sessions.
  The per-PR `incoming` CI job runs it.
- `incoming-public-failures` runs the failure and identity cases and a restart of
  Entryway between two admitted steps, each as its own move. The `incoming` job
  runs it after the journey in the same sandbox.
- `incoming-public-shapes` runs the journey for empty, blob-free, blob-bearing and
  multi-collection repositories. It runs by hand, not in CI.
- `incoming-two-node` runs the journey on the two-node PostgreSQL profile, once in
  each node order, pinning stages to nodes. It is one-off evidence, not a CI gate,
  and runs by hand.

Their results are reported with the change they support, not here. Outstanding:

- No unmodified existing migration tool has been shown to run the incoming flow.
  The patched goat client is a harness and the PDS MOOver fork optional
  corroboration; neither is part of acceptance.
- Two known defects are pinned as observed, with the intended behaviour as
  expected failures: email-code sign-in of a pending account answers 404, so the
  OAuth consent guard for a pending account is not exercised; and a handoff
  signed before the source head moved claims the arrival and holds the DID with
  no supported release, and the status page shows no notice for it.
- A published handoff whose destination account is never created leaves
  Entryway's rotation key on the DID; no supported cleanup exists.
- A single guard over every pending-arrival activation entrypoint, an
  interruption during provisioning (only a restart between admitted steps is
  run), and source writes after export (outside the client-managed contract)
  are not covered.
- A continuation from a claim that lost its lease is covered only by contract
  tests, which do not show the current owner completing the move; a DID that
  becomes hosted after preparation is covered only by a unit test.
- Multi-node operation is not qualified: the two-node run does not run the
  failure cases, does not pin activation, and exercises no real CORS preflight.
- The sandbox does not require invitations, so no run presents one.
- Playwright HTML and JSON reports are not kept: they are written under
  `/app/tests/artifacts` inside the browser container, which is not mounted.
  Only the phase logs under `ACCEPTANCE_REPORT_DIR` survive.

### Public incoming journey

```sh
./tests/local.sh incoming-public-journey
```

After `up`, this runs the one Playwright spec
`tests/browser/incoming-public-journey.spec.mjs` in the owned project's browser
container, selected by `INCOMING_PUBLIC_JOURNEY=1` for the one default shape or by
`INCOMING_PUBLIC_SHAPES=1` for all four shapes as separate Playwright projects (the
`incoming-public-shapes` command sets it); the default browser run does not include
it. It uses the standalone stock source PDS, a stock destination behind
Entryway, Mailpit and managed TLS, and reaches Entryway only through its public
browser pages and XRPC routes: a browser-verified destination email, an
arrival code, a source-signed handoff, creation returning tracked credentials, a
direct client transfer between the pinned endpoints, refresh, and activation
through the stock destination's `activateAccount`, which forwards to Entryway. It
seeds no authority rows and calls no private fixture. The client chooses what to
transfer and when to activate. Before cutover, the client checks the seeded inventory, verifies the exported CAR for the DID and checks the commit signature against the source's PLC signing key. After activation, it compares all record URIs, values and CIDs and all blob CIDs and bytes before OAuth writes. Source writes after export are outside this client-managed contract.

After the move, the browser SDK's authorization-code exchange must issue a refresh token and name the migrated DID as `sub`. The later refresh must present that refresh token and return the same `sub`, the client page's `#issuer` must name Entryway, and the transferred records and blobs must still be served unchanged beside the client's two writes (`expectInventoryRetained`). These checks run in the per-PR single-node journey as well as on two nodes.

The per-PR job uses a blob-bearing profile. For all four shapes, run `./tests/local.sh fresh-group incoming-public-shapes` (or `./tests/local.sh incoming-public-shapes` after `up`). The same full journey runs serially for empty, blob-free, blob-bearing and multi-collection repositories. For a referenced blob, it checks that the destination reports the missing CID before upload and complete counts afterwards. Every shape records the destination's `checkAccountStatus` revision before the valid import and requires a different one afterwards, so an import of an empty repository is told apart from a no-op. Before the valid import, the blob-bearing journey (so every per-PR run) and the multi-collection journey also send the paused destination three malformed copies of their own verified export and require each refusal to leave the destination's status and export unchanged. The journey asserts, against the recorded release, that a record block altered under its CID and a CAR cut inside a block both get 500 `InternalServerError`, and that a well-formed CAR with one record's block removed gets 400 `InvalidRequest`. The removed block is a chosen record's, wherever it sits, because the stock export orders blocks by revision and CID and its final block is not reliably a record. The 500s are the generic answer to an error thrown while the PDS reads the CAR (`verifyIncomingCarBlocks`), not an integrity-specific status. The refusals are stock PDS behaviour, asserted in the per-PR `incoming` job so that a PDS upgrade changing them fails CI. The byte surgery itself has a native test, `tests/support/helpers/incoming-journey.test.mjs`. List the
spec without a sandbox to verify discovery of either selection:

```sh
INCOMING_PUBLIC_JOURNEY=1 npx playwright test --config tests/playwright.config.mjs --list
INCOMING_PUBLIC_SHAPES=1 npx playwright test --config tests/playwright.config.mjs --list
```

`fresh-group incoming-public-mechanisms incoming-public-journey contracts` runs the
same steps in one disposable project. A skipped, synthetic or negative-control
result is not a public qualification; report only an executed managed run.

### Visual gallery for the account and OAuth screens

On the frozen candidate in a clean worktree, opt into gallery capture
with a unique, nonsecret run ID. Use a new report directory for each run:

```sh
run=visual-$(date +%s)
report="$PWD/tests/artifacts/$run"
VISUAL_GALLERY_RUN_ID="$run" ACCEPTANCE_REPORT_DIR="$report" \
  ./tests/local.sh fresh-group browser contracts
node tests/browser/support/visual-gallery.mjs \
  "$report/visual-gallery" "$(git rev-parse HEAD)" "$run"
```

The browser phase renders every catalogued state at desktop (1440×900) and
mobile (390×844) viewports and refuses a missing or stale pair. Gallery capture
checks that OTP fields are empty and masks populated passwords and generated
app-password results. Use synthetic accounts only and keep raw artifacts private.
Open `visual-gallery/index.html` and confirm the missing-pairs list is empty.
The mobile-menu state shows the open menu at mobile width and the persistent
navigation at desktop width. Human visual review is separate: compare neutral screens to the pinned neutral
ePDS references and trusted-client screens to their pinned trusted references;
record adapted screens and the picker-label decision before handoff.

### Account lifecycle on two nodes

Run `./tests/local.sh fresh-group account-lifecycle-two-node` in a fresh owned
project. The phase uses the two-node PostgreSQL profile and checks revocation on
one node, refresh refusal on the other, a surviving control, and the same
DPoP-bound access token before and after its actual expiry. It is one-off
evidence, not a CI gate. The phase log is `account-lifecycle-two-node.log` in
the report directory; record the revision and result with the change.

### Cross-entry incoming-first check

Run `./tests/local.sh fresh-group cross-entry-incoming-first` in a fresh owned
project. On the two-node PostgreSQL profile, this creates a pending incoming
arrival on one node and checks that the authenticated managed console on the
other refuses it. It checks the incoming claim and saved arrival, PLC audit and
destination repository status remain unchanged. This one-off check does not
complete the incoming move or exercise a managed-first race, and is not a CI gate.

These cross-entry checks are policy refusals, not competing successful admissions.
Managed confirmation calls `createAccountMigration.importAccount`, which requires
local active or deactivated authority for the DID before confirming the proof and
committing the shared claim, target reservation (with registry placement), managed
journal and checkpoint. Incoming preparation requires the DID to be unhosted;
`createAuthenticatedArrival` also calls `claimArrival` inside the stock handoff
or staged creation transaction. Even with a previously prepared arrival, that
write rechecks the local account and binding before claiming the DID, refusing
409 `IdentityConflict` if either is present. The earlier preparation does not
waive that check. Two PostgreSQL connections do not make these conditions
compatible on the same valid account state. The advisory lock order in
`tests/contracts/active-did-transfer.test.mjs` tests the common store, not these
admission transactions.

### Managed transfer history and retained-host return

For operators qualifying managed return recovery, run
`./tests/local.sh managed-return-restart` in a disposable rootless sandbox. This profile
exercises A→B→C→A and a held successful PLC response, then restarts the same
SQLite container and uses exact-attempt observe-only recovery. It is not a
PostgreSQL takeover test. The controller retains sanitized run evidence in the
project's private artifacts directory; a failed run is not proof of recovery.

Run `./tests/local.sh transfer-history` in a disposable AiaB project. The managed
PDSes must run the same unchanged image. The existing empty and populated A→B→C
journeys verify distinct completed operations. A separate account exercises A→B→A:
A must still have a deactivated repo before the return, and B receives a new
record and blob after the first move so reactivation alone cannot pass. After
returning to A, the signed CAR must use A's original repository key and include
both record CIDs; the exact blob inventory and bytes must match. B must remain
deactivated. The PLC audit must add exactly one update extending B's head,
restoring A's endpoint and key without changing rotation keys.

After restarting the same Entryway container, the browser rechecks placement,
repository state and audit. Read-only checks correlate the two persisted journals
with the verified prior and retained source commits, canonical PLC operation,
active account placement, released transfer claim and observed custody event.
This live control returns to the immediately preceding source; it does not exercise a
return from a later host or concurrent admission. Offline contracts also cover saved
retained-host history and independently verified source and retained repository roots.

### Public incoming journey on two nodes

```sh
./tests/local.sh fresh-group incoming-two-node
```

This is one-off evidence, not a CI gate: no workflow runs it, and its result is
reported with the change it supports, not recorded here. `fresh-group` exports
`DATABASE_BACKEND=postgresql`, `DEPLOYMENT_MODE=multi-node`,
`ENTRYWAY_PROFILE_NODE_COUNT=2` and `DATABASE_URL` (the profile scripts' value)
before `prepare` and `up`. Installation then adds the second node
(`entryway-replica`) and the profile ingress in front of both nodes, and both
nodes start against the one PostgreSQL database. The step runs alone in its
group, because the other steps assume one Entryway container.
`./tests/local.sh incoming-two-node` runs the same step in an owned project that
was prepared and started with those four settings exported, and refuses without
them. It is kept out of `run-resilience-profile.sh`, whose exercise has a
480-second deadline.

The step runs `tests/browser/incoming-public-journey.spec.mjs` with
`INCOMING_TWO_NODE=1` as two Playwright projects, `entryway-first` and
`entryway-replica-first`; the second swaps the node roles. The phase log uses
the `incoming-two-node` prefix. The spec reads both nodes' instance IDs from
the ingress (`/__profile/nodes`) and requires two ready, distinct processes. Each
Entryway-facing stage is pinned to one node: XRPC calls send the ingress's
`x-profile-node` header, and browser pages route every request to the issuer
origin, including redirects and the OAuth SDK's own fetches, with that header
added. A route sees only the first URL of a redirect chain, so the confidential
client's authorization, which starts on the client's origin and redirects into
the issuer, is pinned with context-wide extra headers instead; that stage fails
if it makes any scripted (fetch or XHR) request to the issuer. Every pinned
request also carries an `x-profile-stage` tag unique to its stage, which the
ingress records on the receipt and strips before forwarding. A stage is judged
by its tagged receipts (`/__profile/receipts`, which records the node,
instance, method, path, status, whether the request was pinned and the tag) and
by the issuer responses to browser requests started inside it, not by when a
response arrived: each must name the pinned node and its `x-entryway-instance`.
A response that arrives after the next stage began is still attributed to the
stage that sent it. Untagged requests are forwarded and recorded as before, and
the resilience profiles, which read only `/__profile/nodes`, are unaffected.

| Stage                                                            | First project      | Second project     |
| ---------------------------------------------------------------- | ------------------ | ------------------ |
| Browser email proof and `/incoming/prepare`                      | `entryway`         | `entryway-replica` |
| Handoff (`submitPlcOperation`, with both refusals)               | `entryway-replica` | `entryway`         |
| `createAccount`, its replay and the paused `getSession`          | `entryway`         | `entryway-replica` |
| Tracked `refreshSession`                                         | `entryway-replica` | `entryway`         |
| Activation, forwarded by the stock destination                   | observed           | observed           |
| Password `createSession`                                         | `entryway`         | `entryway-replica` |
| Tracked family `refreshSession` after deactivating the source    | `entryway-replica` | `entryway`         |
| Email-code session, then SDK authorization and its code exchange | `entryway`         | `entryway-replica` |
| SDK refresh of that grant, then a write                          | `entryway-replica` | `entryway`         |
| SDK revocation and the account page                              | `entryway`         | `entryway-replica` |
| The confidential client's browser requests                       | `entryway-replica` | `entryway`         |

Consecutive pinned migration stages must be served by different instances for
the same DID, judged on the instance IDs each stage observed in its receipts
and response headers, not on the configured order; each stage must observe
exactly one. After the move, the authorization-code exchange and the refresh
both answer at the issuer's `/oauth/token`; the refresh presents the refresh
token that the code exchange issued, returns the same subject, and the next
write uses a different access token. The transferred records and blobs are then
still served unchanged beside the two client writes. Alternating instance IDs
alone is not the claim: each stage continues state the previous stage left on
the other node.

Not pinned, only observed: import and blob upload go to the destination PDS, not
Entryway. Activation goes to the stock destination, which forwards it to
Entryway itself through the issuer URL, so the ingress chooses the node. The spec
requires at least one unpinned `activateAccount` receipt with status 200 and
records its node; it does not claim which node will serve it. Requests that the
confidential client's server or a PDS makes are recorded per stage as unpinned
receipts. After its tests, passing or not, each project prints its stage table
as `node-stage` lines to the phase log, `incoming-two-node.log` in the report
directory: the stage, whether it was pinned, the node and instance ID, and for
pinned stages the observed instance IDs and the method, path and node of each
unpinned receipt and of each pinned receipt from another stage that landed in
its window. It prints no DID, credential or body.

Context-wide extra headers, as the resilience profile uses for its confidential
client, stopped the browser SDK's cross-origin login before consent, so the
two-node run routes only issuer requests. While any route is active, Playwright
(1.58.2, `crNetworkManager.js`) fulfils every intercepted CORS preflight itself
with allow-all headers, whatever its origin, including those to the destination
PDS. No route stage therefore exercises a real preflight, and the
headers-pinned stage makes no scripted issuer request. In the single-node
journey no route is installed, so preflights reach the real services: Entryway
(the OAuth provider routes it mounts) answers `/oauth/*` preflights, and the
Caddy ingress (`tests/support/entryway-ingress.Caddyfile`, `atproto_cors`)
answers `/xrpc/*` and `/.well-known/atproto-did` preflights before they reach
Entryway. List the selection without a sandbox:

```sh
INCOMING_TWO_NODE=1 npx playwright test --config tests/playwright.config.mjs --list
```

### Public incoming failure cases

```sh
./tests/local.sh incoming-public-failures
```

After `up`, this runs the public failure cases of the
[incoming flow](../tests/flows/incoming-public-migration.md#failure-and-restart-cases)
through the same public pages and XRPC routes as the journey, in three browser
phases selected by `INCOMING_PUBLIC_FAILURES=1` and `INCOMING_FAILURES_PHASE`.
Phase `cases` (`tests/browser/incoming-public-failures.spec.mjs`, then
`tests/browser/incoming-public-identity.spec.mjs`) needs no restart:
an expired and a foreign source service JWT before admission, a destination email
an account took after preparation, a destination handle or DID the target already
hosts, a discarded `createAccount` response recovered
with `/incoming/recover`, the pending account before activation, a move
without a recovery key, and two PLC head changes at the source: one between the
published handoff and creation, and one that supersedes a signed handoff before it
is submitted. The source changes are ordinary `updateHandle` requests, which the
stock source signs and publishes itself. Each case is its own move with fresh
accounts.

Two known defects are pinned as observed. Email-code sign-in of a pending
account, at `/login` and in OAuth authorization, is documented to succeed and
show the pending page; today it answers 404 "Unable to continue" with no
session. A handoff signed before the source head moved is refused with 409
`OperationRecoveryRequired` but claims the arrival, which then holds the DID
(see the flow's case 9). Ordinary tests whose titles start "observed today:"
pin what happens now, so any change fails them, and four separate tests assert
the documented or intended behaviour under `test.fail`: the two sign-ins, a
superseded handoff refused without a claim, and the status page's
unresolved-request notice for the claimed arrival. Playwright counts those four
as expected failures and the run as passed; an unexpected pass fails it. The
phase result is the Playwright totals line and exit status. The summary filter
(`scripts/ci-summary.py`) strips colour, so it prints these four titles with
`status=failed`: Playwright marks an expected failure with a green cross. Read
those four lines as expected failures, not as a failed run.

Phases `before-restart` and `after-restart`
(`tests/browser/incoming-public-restart.spec.mjs`) run apart from those cases: the
first stops after the handoff is admitted and published, the controller restarts
the Entryway service and waits for it, and the second renews the arrival code,
replays the handoff and makes the first `createAccount`. Before that first
creation it sends the same body with a JWT bound to `submitPlcOperation` and
expects 403 `AccountMismatch`, which shows that no creation admission was saved
(an exact replay of one would succeed without a credential). The controller reads
the Entryway container's `.State.StartedAt` before and after the restart and fails
with `code=RESTART_NOT_OBSERVED` unless it changed. This is a restart between
admitted steps, not an interruption during provisioning. Both restart phases run
even when phase `cases` fails, but `after-restart` runs only after a passing
`before-restart`. The command fails if any phase fails.

Specs run in the browser container and cannot restart services, so the restart
case carries its state (the source session, arrival code and signed operation) in
one 0600 file in a private `mktemp -d` directory inside the sandbox checkout,
mounted only into those two runs. It is outside `ACCEPTANCE_REPORT_DIR`, never
printed, and the controller removes it on every exit. Each phase writes its own
Playwright reports (`incoming-public-failures`,
`incoming-public-failures-before-restart`, `incoming-public-failures-after-restart`)
and log. Sign-in and fresh email codes are entered through `evaluate`, and arrival
codes travel only in the `Entryway-Arrival-Code` request header, so no step title
carries them. Only statuses and error names of refused calls are asserted.

Rate-limit headroom, from the source defaults (fixed 10-minute windows kept in the
database, so the restart does not reset them): the target makes twelve
`/incoming/prepare` requests (eleven in `cases`, five of them refused, and one
before the restart; one more in `cases` once the superseded-handoff defect is
fixed) and two ordinary signups against the per-IP signup budget of 30, and
eight `createAccount` requests with an arrival code (six in `cases`, two after the
restart) against the per-IP `createAccount` budget of 30. Both
budgets are shared with ordinary signup and with the journey that runs before in
the same sandbox (one preparation, two creations). Handoff submission has no
budget. Browser email sign-in has no per-IP budget. Its budget is five codes per
address per window, and two automatic OAuth codes per DID. The busiest address,
the `cases` destination email, gets up to five sign-in codes: preparation, the
two pending `/login` sign-ins, and the two OAuth sign-ins if they fall back to
the email form. That is the limit, so add no further sign-in to that address.
Fresh incoming codes are limited to five per user per window; the target-conflict
owner asks for four and the observed superseded-handoff owner for three, the others
for two or fewer.

Not every identity case can be provoked through public endpoints. A continuation
from a claim that lost its lease, and a DID that becomes hosted after preparation,
are left to the contract tests; the
[flow](../tests/flows/incoming-public-migration.md#failure-and-restart-cases) gives
the reasons and the tests. For a lost lease those tests show that a stale owner
is refused with `OperationLeaseLost`, that its successor resumes the claim and
then needs recovery for an open receipt (`OperationRecoveryRequired`) or ends
pending, and that the listed arrival storage writes refuse a stale owner
(`claimArrival` is not among them). They do not show the current owner going on
to complete the move, and no live run shows it. The two-node run adds no such
case: two nodes contend for a live lease (`OperationPending`) rather than lose it.

List the three selections without a sandbox:

```sh
INCOMING_PUBLIC_FAILURES=1 npx playwright test --config tests/playwright.config.mjs --list
INCOMING_PUBLIC_FAILURES=1 INCOMING_FAILURES_PHASE=before-restart npx playwright test --config tests/playwright.config.mjs --list
INCOMING_PUBLIC_FAILURES=1 INCOMING_FAILURES_PHASE=after-restart npx playwright test --config tests/playwright.config.mjs --list
```

The per-PR `incoming` job runs this command after the journey in the same sandbox.
Each phase creates its own stock source accounts and destination emails, so it
does not depend on accounts the journey made.

### Public incoming journey with goat

```sh
./tests/local.sh incoming-goat-journey
```

After `up`, this repeats the public journey with a third-party client. The harness
does the browser step (verified email, `/incoming/prepare`) and reads the source
PLC token from Mailpit. The migration is the public
[goat](https://github.com/bluesky-social/goat) CLI built from its pinned commit and
a patch in `tests/support/goat/` (`Dockerfile` plus `entryway-incoming.patch`;
provenance in the [reuse assessment](reuse-assessment.md#goat-test-client-provenance)).
Only goat's CLI and session handling and indigo's XRPC and auth client are
independent. The Entryway migration logic in `account_migrate_entryway.go` is
written in this repository against the incoming contract, so the run checks the
contract against an outside client stack, not an outside implementation of it.

The patch adds `account migrate --arrival-code` (or `ENTRYWAY_ARRIVAL_CODE`),
`--handoff`, `--destination-endpoint`, `--skip-preferences` and the test-only
`--pause-after-import`. Without `--arrival-code` the stock path is unchanged and
the new flags are refused, which the image build checks. goat exports the repo
and lists blobs before the identity moves, then imports and fetches blobs from the
source's public endpoints. The spec passes `--skip-preferences` because, without an
AppView, the stock PDS does not register the preferences routes at all, so
preference migration is not covered. It passes `--pause-after-import 320s` so the
300 s tracked access token expires: goat refreshes at Entryway, retries the blob
upload and activates with the rotated token, and the spec requires goat's
"destination session refreshed at entryway" line. This makes the migration test
take about six minutes.

goat logs in to the source with its stock password login and keeps that password
in a 0600 state file in a temporary `HOME` inside the browser container, removed
after the run. The static binary is mounted into that container, which trusts the
sandbox CA through `SSL_CERT_FILE`, so TLS verification stays on. The run asserts an
active destination serving the record and blob, a PLC document naming the
destination endpoint and handle, and a deactivated source. Unmodified stock goat is
not expected to work: it sends a password and skips the arrival code. The spec is
selected only by `INCOMING_GOAT_JOURNEY=1`. Printed goat output has the arrival
code, PLC token, source password, invite code and JWT-shaped strings redacted.

### Public incoming journey with the PDS MOOver web UI

```sh
./tests/local.sh incoming-moover-journey
```

After `up`, this drives a fork of the [PDS MOOver](https://tangled.org/pds.dad/pds-moover)
web UI that carries the unmerged Entryway mode, in Chromium. The command builds the UI from its pinned commit
(`tests/support/pds-moover/Dockerfile`; provenance in the
[reuse assessment](reuse-assessment.md#pds-moover-test-client-provenance)) and starts it
as the `pds-moover` sandbox service (compose profile `moover`, so `up` never builds
it). Its route is `https://moover.atmosbox.internal`: the stock PDS
authorization server refuses client IDs on `.test`, and the source PDS fetches the client metadata over
the sandbox CA.

The spec creates a stock source account with a record and a blob, prepares the
arrival on Entryway's `/incoming` page, then in the UI signs in to the source through
the stock PDS authorization page, ticks Entryway mode, pastes the prepared block,
confirms the added rotation key, requests the PLC token (read from Mailpit),
accepts the provider policies and runs the migration to the finish panel. It
asserts an active destination serving the record and blob, a PLC document naming
the destination endpoint and handle, and a deactivated source.

The stock PDS answers `deactivateAccount` from an OAuth session with 403 (`OAuth
credentials are not supported for this endpoint`), so the UI documents the outcome and
offers its password form for the old account. The spec uses that form and requires
the UI to report the source as deactivated. In Entryway mode the UI leaves the optional email field empty and the spec asserts
it, because Entryway binds the email verified on its own page.

The built UI reaches plc.directory, slingshot and Cloudflare DoH at fixed public
addresses. The spec answers those three from the sandbox PLC directory and PDS with
Playwright routing (the same approach as the upstream mock e2e) and aborts every
other non-sandbox request. Requests to sandbox hosts continue to the real service,
so Chromium checks the CORS headers on the real responses. While a page route is
installed Playwright answers the browser's preflights itself, so the journey does
not exercise the ingress preflight. Typed secrets are set through `evaluate`, so
no Playwright step title carries them, and none are printed.

The sandbox puts a Caddy proxy in front of Entryway
(`tests/support/entryway-ingress.Caddyfile`, the block from the "Browser access to
XRPC" section of the deployment profiles guide with only the site address changed,
plus lines for the sandbox gateway's extra proxy hop and no admin endpoint). All Entryway routes in the
sandbox go through it, including the resilience profiles, where the Caddy upstream
(`ENTRYWAY_UPSTREAM`) is the profile ingress and the chain is gateway, Caddy, profile
ingress, nodes. The `browser` suite asserts the ingress directly with plain
requests (`tests/browser/entryway-ingress-cors.spec.mjs`): a preflight carrying
`entryway-arrival-code` on `/xrpc/*` and `/.well-known/atproto-did`,
`Access-Control-Expose-Headers` and one `Access-Control-Allow-Origin` on `/xrpc/*`,
one `Access-Control-Allow-Origin` on `/oauth/*`, and none on `/incoming` or `/login`.
The journey command always removes the `pds-moover` container. Group cleanup and
`down` also stop services in other compose profiles (such as the database), and fail
when any container of that project survives; `down` keeps volumes.

Contributors qualifying the dormant incoming-arrival composition run
`./tests/local.sh incoming-arrival-live` after `up`, which has already enrolled the
sandbox hosts. This creates fresh stock
source accounts with different source and destination handles, obtains source
service credentials and Mailpit-confirmed PLC signatures through public APIs,
and calls the internal preparation/admission/provisioning composition. Destination
browser proof uses the real Better Auth and mail producers; no identity or arrival
rows are seeded. The test asserts the saved signed move matches the directory
head, administrator inspection and deactivation succeed before binding, and the
destination remains inactive and bound-pending without repeated creation.
Applied-but-lost creation and deactivation controls first assert that automatic
retry stays blocked and the owner remains unbound. After the disposable dispatcher
exits, this command stops and restarts both owned destination PDS workers, then
approves observe-only recovery in a new dispatcher. Recovery must bind pending
without another creation or reservation. Run this disruptive phase alone: it
restarts this project's destination services. This suite does not activate a public
migration route or qualify the accepted C4 client-managed journey, tracked
credentials or guarded activation. Its private fixture databases and browser
recovery receipts remain in the owned artifact directory; never publish those
receipts.

Use the owned-project cleanup procedure below, including after failures.

Runtime configuration comes from environment variables. `SERVICE_CONFIG_PATH` is
optional and has no default; it names a JSON file whose keys an unset variable
keeps.
`DATABASE_BACKEND` selects SQLite or PostgreSQL and `DEPLOYMENT_MODE` selects the
single-node or multi-node profile. SQLite uses `account-authority.sqlite` under
`STATE_DIRECTORY` (default `/data`); PostgreSQL requires `DATABASE_URL`. See
[database configuration](database.md) for validation and profile limits.
The schemas require fresh state; do not resume a sandbox or restore a database
from an incompatible schema generation.

`fresh` generates its own runtime path, project name and report directory; the
explicit location/name overrides apply to persistent commands.

Default fresh-run reports go to `tests/artifacts/<run>/<group>`, with each group's
console output in `tests/artifacts/<run>/<group>.log`. Inspect the reported
runtime path before resuming or cleaning up retained failed state. Never include
sandbox state, generated credentials or private CA material in reports.

### Outward no-move preflight (A0′)

Audience: contributors who prepare and review the TECH-690 outward preflight. The
task: prepare a disposable project, run the preflight once against it, and read
the result. This is a local, rootless, one-project-at-a-time procedure. It is not
part of `fresh`, `all` or CI, and no `local.sh` command starts it.

The preflight drives the pinned PDS MOOver fork UI (the commit named in the
[reuse assessment](reuse-assessment.md#outward-preflight-fork-pin)) from a hosted
Entryway sign-in up to the review step of its move wizard, and observes every
request the fork page makes. It never presses the control that signs the move.
It runs on the managed `@atproto/pds` 0.6.0 platform the sandbox ships, with a
registry-enrolled sandbox, and needs the same Docker, Node and Git prerequisites
as the rest of this guide plus a Docker context named `rootless` on a rootless
daemon. The preparation and the launcher both refuse `CI`, `GITHUB_ACTIONS`,
`DOCKER_HOST` and any other Docker context.

#### Run it

1. Commit the change to be tested and leave the checkout clean. The preparation
   refuses a dirty tree and any revision other than the checkout's `HEAD`.
2. Prepare a project. `PROJECT` must be
   `hypercerts-entryway-tech690-departure-<12 to 32 lowercase letters or digits>`
   and `SHA` the full 40-character `HEAD`:

   ```sh
   bash tests/support/prepare-outgoing-moover.sh PROJECT SHA
   ```

   It archives that snapshot, runs `local.sh prepare` and `local.sh up` (drift
   checks, test images, access, registry enrolment), builds the fork image from
   the pinned commit under a project-owned tag, starts the fixture
   (`tests/support/outgoing-moover.compose.yaml`: Entryway's browser-client
   metadata URL points at the fork, and the fork's resolver and PLC directory
   point at the sandbox), starts an idle browser runner for 3600 s and writes a
   private inspection to `tests/.runtime/PROJECT-preparation/fingerprint.json`.
   It refuses an existing project name, existing project resources, a
   non-rootless endpoint and a failed phase, and it dispatches nothing.

3. Run the preflight once, from the same checkout and while the idle runner has
   at least 1020 s left (the 900 s test timeout plus a 120 s margin):

   ```sh
   node tests/support/run-outgoing-moover-preflight.mjs tests/.runtime/PROJECT PROJECT
   ```

   The launcher re-inspects the runtime with the departure harness's inspector,
   requires the result to equal the preparation's fingerprint, checks that each
   bound preflight file inside the browser container has the byte digest of the
   same file at the prepared revision, checks that every relative import of those
   files stays inside the bound set, and only then dispatches the fixed Playwright
   config with a bounded environment. It accepts no other flags or paths. A
   refusal prints `outgoing-preflight dispatch=refused reason=<word>` (one of
   `environment`, `sandbox`, `inspection`, `fingerprint`, `files`, `lifetime`,
   `envelope`, or `review` for any other refusal) and dispatches nothing.

4. Tear the project down yourself; neither script does. Remove the project's
   containers, volumes, images and `tests/.runtime/PROJECT*` paths, and verify
   by label and name that nothing of the project survives.

The run includes the refresh idle (the issuer's five-minute access-token lifetime
plus 30 s) and is bounded by the 900 s test timeout. Dispatch once per prepared
project and do not retry inside it; the preflight launcher spends no guard, so
this is a procedure, not something it enforces.

#### Reading the result

The launcher prints only receipts it has parsed and re-serialised from a closed
vocabulary, so no URL, body, token or message can appear in its output:

| Line                                                                     | Meaning                                                                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `outgoing-preflight stage=<stage> status=<status>`                       | One per stage; status is `passed`, `failed`, `blocked`, `unexercised` or `pending`                      |
| `outgoing-preflight failed-step=<stage>:<step>`                          | The static step token the failed stage had reached                                                      |
| `outgoing-preflight count=<name> n=<integer>`                            | A count of requests or responses, never content                                                         |
| `outgoing-preflight scope=<full or diagnostic> missing=<stages or none>` | `full` only when every stage of the variant passed                                                      |
| `outgoing-preflight receipt-set=complete` or `incomplete`                | One scope receipt, exactly one receipt per stage of the variant, and statuses that agree with the scope |
| `outgoing-preflight runner-exit=<n>`                                     | The runner's exit status                                                                                |
| `outgoing-preflight verdict=<token>` or `verdict=none reason=<word>`     | The pattern's token, or the first rule that failed                                                      |

A zero runner exit is not a pass by itself. The launcher exits 0 only when the
runner exit is 0, the receipt set is complete and full, no `failed-step` receipt
is present and every count rule of the variant's pattern holds. The two patterns
live as data in `tests/support/outgoing-moover-preflight.mjs`
(`preflightPatterns`).

**Main run** (`verdict=a0-main-pass`). Stages, all `passed`:
`strict-local-services`, `fixture-signup`, `public-identity-baseline`,
`fork-oauth-signin`, `wizard-presign-staging`, `canonical-head-unchanged`,
`fork-resume`, `natural-token-refresh`. Counts:

| Count                                                                                 | Rule                                   |
| ------------------------------------------------------------------------------------- | -------------------------------------- |
| `par-requests`, `par-responded`                                                       | both 2                                 |
| `par-201`, `par-400`                                                                  | both 1                                 |
| `code-grants`, `refresh-grants`                                                       | both 1                                 |
| `token-nonce-challenges`                                                              | at most 1                              |
| `loads-with-session`                                                                  | at least 1 (three in the designed run) |
| `pds-nonce-challenges`                                                                | at most `loads-with-session`           |
| `plc-reads`                                                                           | at least 2                             |
| `spaces-managed-posts`, `spaces-managed-reads`                                        | each equal to `loads-with-session`     |
| `spaces-target-posts`                                                                 | 1                                      |
| `foreign-responded`, `move-writes`, `unexpected-writes`, `plc-other`, `xrpc-unlisted` | all 0                                  |
| `foreign-attempts`                                                                    | informational only                     |

The fixture account is created through public signup and lands on whichever
managed host the registry chooses; the managed origin is read from its DID
document, not assumed. The natural refresh is the reload after the idle: it must
produce exactly one 200 `refresh_token` grant with a DPoP proof and the fixture
`sub`, and no new authorization-code grant. The session leg requires every
document load that reads the session to see at most one `use_dpop_nonce`
challenge followed only by 200s, and each 200 must carry a DPoP proof and name
the fixture DID and handle, read when the response arrived.

**Control run** (`--variant control`, `verdict=a0-control-pass`). It answers a
different question: does the fork fall back to a production resolver or
directory when its configured ones fail? Prepare and dispatch a separate
project with `--variant control` on both commands, for example
`bash tests/support/prepare-outgoing-moover.sh PROJECT SHA --variant control`.
Its overlay (`tests/support/outgoing-moover-control.compose.yaml`) points the
fork's handle resolver and PLC directory at the sandbox Mailpit origin, which is
valid HTTPS inside the sandbox and neither a resolver nor a directory. The
control spec signs in through the fork's own form with the fixture's handle and
then with its DID, and requires each attempt to reach the wrong origin as a read,
the form to stay put, and nothing else to happen. Stages, all `passed`:
`strict-local-services`, `fixture-signup`, `public-identity-baseline`,
`control-resolver-refused`, `control-directory-refused`,
`canonical-head-unchanged`. Counts: `par-requests`, `code-grants`,
`production-resolver-attempts`, `production-directory-attempts`,
`sandbox-plc-reads-from-fork` and the five zero buckets above are all 0. The
production origins counted are the Cloudflare DoH, `public.api.bsky.app`,
`bsky.social` and `plc.directory`; a request counts even if it never gets a
response. The control's fingerprint differs from the main one only in those two
values, so each launcher refuses the other variant's runtime.

#### What the recorder admits

Each request of the fork page is classified once on arrival, from a surface
table (`forkSurface` in `tests/support/outgoing-moover-fork-surface.mjs`) whose
entries each cite the fork file and line at the pin, or the PDS or OAuth package
file they were read from. Re-derive that table whenever the pin changes. The
facts a leg needs (status, DPoP proof present, rejection error, grant type and
`sub`, session DID and handle, head CID) are read when the response arrives,
never later. A few fixed foreign requests that the fork page hard-codes (the footer images,
the handle typeahead and the fork's placeholder directory host) are tolerated
only while they get no response, because the sandbox browser has no route out;
any other foreign request, any other non-GET XRPC (the Spaces probes below are
judged only by their admission rules), any issuer write outside the allowlist
and any PLC request other than the fixture's DID-document read fails closed.

The managed 0.6.0 platform does not auto-advance the fork's sign-in, so the
driver presses `#continue-without-spaces`, never `#spaces-sign-in-again`, and
the Spaces probes are admitted by exact rule, per fork document load that holds
a session (the OAuth callback document and each reload; a client-side navigation
opens none):

- one `POST com.atproto.space.authorizeSpaceSync` with body `{}` to the managed
  origin, answered exactly 400;
- then one logical `GET com.atproto.space.listSpaces?limit=1` to the managed
  origin, answered exactly 403 (the issuer drops `space:*`, so the PDS refuses
  the read), optionally preceded by one 401 `use_dpop_nonce` challenge of the
  same request;
- once the wizard holds a destination URL, one unauthenticated
  `POST authorizeSpaceSync` with body `{}` to the move target, expected once in
  total, answered with status 400 and error `InvalidRequest` (the status and
  error name are matched, never the message). The fork sends it 400 ms after the
  destination URL settles and nothing in the UI avoids it.

Anything else is refused: `listSpaces` with another query (`limit=0` included),
a 2xx on any of the three, any other status, a second request of a kind in one
load, a Space request to another origin, any other `com.atproto.space.*` or
`memberspace.*` method, and a probe before the first fork document load. A
200 on `listSpaces?limit=1` would mean the session can read Spaces; the run
fails there and the question belongs to the Spaces work, not to the harness.

#### What a pass does not prove

- Any move step. No signing, PLC write, activation or deactivation is exercised,
  and the move control is never pressed.
- Departure with Spaces data, or the tool's own Spaces phase. The departure
  spec refuses the sign-in's and the wizard's Spaces probes before the move,
  because no rule admits them for a departure run, so it cannot pass on the
  managed platform until that admission is decided.
- The migrator's own destination probe before it creates the account, and its
  production defaults for slingshot, DoH and the public API. The surface table
  records these and the other facts a departure run must re-derive under
  `a2Risks`.
- Anything on GitHub CI, a review by anyone, or a different fork pin.
- The departure spec (`tests/browser/outgoing-moover-journey.spec.mjs`). Its
  sign-in and wizard use the same drivers, but it is never dispatched by the
  preflight, and its one-shot launcher (`run-outgoing-moover.mjs`) is unchanged
  by it.

A passing receipt set stands for the head it ran on. It stands for a later head
only if nothing the run builds or executes differs between the two: every bound
file is byte-identical (the launcher's `preflightFiles` and
`controlPreflightFiles` in `tests/support/outgoing-moover-preflight.mjs`, the
shared modules listed beside them, and the inspector inventory in
`tests/support/run-outgoing-moover.mjs`), and nothing changed under `src/`, in a
package manifest or lockfile, in any Dockerfile, build script or preparation
script the run builds with, in a stack template or compose overlay, in
`tests/local.sh`, or in the sandbox, fork or PDS pins. Otherwise run it again on
the new head.

#### Native checks

These run on the host with no sandbox and are part of `npm run test:transfer-helpers`:
`outward-sandbox.test.mjs`, `outgoing-moover.test.mjs` (gate and departure
launcher), `outgoing-moover-preflight.test.mjs` (receipts, ledger, both
patterns), `outgoing-moover-fork-surface.test.mjs`,
`outgoing-moover-traffic.test.mjs`, `outgoing-moover-legs.test.mjs`,
`outgoing-moover-drivers.test.mjs`, `prepare-outgoing-moover.test.mjs` (the
preparation against a stubbed Docker) and `run-outgoing-moover-preflight.test.mjs`
(launcher refusals and the import closure). They exercise fixtures of requests
and a stubbed Docker; they do not run the fork, a browser or a sandbox, so a
green native run is not a preflight pass.

### Departure facts: snapshot, restore and parallel legs (diagnostic)

Audience: the operator of the TECH-690 B0 live round, who needs one build of the
pre-probe state, restored once in place, with three probe legs run together.
This is a diagnostic that records how the recorded PDS image and Entryway answered
named calls; it meets no acceptance item. The build and the legs themselves are
unit B0-U2b; until that lands the group's build and leg slots are stubs that
refuse to run outside the native tests.

Run it from a frozen, clean, detached worktree at the reviewed head, with rootless
Docker, no other AiaB project being created on the machine, and nothing else
running in the same worktree:

```bash
./tests/local.sh departure-facts
```

The group allocates one project and one private run directory under
`tests/.runtime/departure-facts-*` (mode `0700`, with an owner manifest), then runs
these phases in order and prints `departure-facts phase=<name> status=started`
before each:

1. `build`: the pre-probe state (the build slot writes the facts and the private
   sidecar).
2. `capture`: stop every container of the project without removing it (so the
   project keeps its network, subnet and registry trust), archive each volume
   carrying this project's Compose label from a one-shot helper container, and
   archive `state/` and `compose.yaml`. The bundle manifest holds fixed tokens
   only.
3. `restore`: refused unless the network, `state/` and every archive digest match
   the manifest; each volume is emptied and extracted in place; then
   `./tests/local.sh up` runs unchanged. The run stops if it prints
   `registry-targets=updated` or `REGISTRY_TARGETS_CHANGED`, or does not print
   `registry-targets=unchanged`, `activated=false` and every host enabled.
4. `gate`: worktree head and tree equal the manifest; every image is re-checked
   against the build's record (`up` rebuilds worktree images, so a rebuilt local
   image is recorded as `rebuilt`; a different reference PDS, PLC or database image
   fails); DID facts and account stages equal the manifest; the clock is sane.
5. `legs`: legs `A`, `B` and `X` run at the same time as separate process groups. A
   failed leg does not stop the others and makes the exit non-zero.
6. `receipts`: `departure-facts-restore-gate.txt` in the report directory carries
   receipt statements 9 to 11 and the bundle identity as digest tokens.
7. `teardown`: scoped `down --volumes --remove-orphans`, then the run asserts no
   container, volume, network, image tag, helper container or bundle remains.

A signal stops the legs and still tears down. The bundle holds sandbox secrets (CA
key, PDS secrets, rotation keys, the sidecar); it never leaves the run directory
and is gone when the run exits. The one exception is a step the owner guard
rejects: the run then preserves the run directory untouched, because it can no
longer prove it owns it, and says so.

To keep a failed run for a read-only root-cause pass, start it with
`DEPARTURE_FACTS_HOLD_BUNDLE=1`: a failed run then keeps the project and the run
directory and prints `Held bundle for root-cause pass: <directory>`. Close the pass
with `./tests/local.sh departure-facts-release <directory>`, which tears down the
project, removes the directory and prints `bundle=absent`.

The harness-only spare, for the operator of a held run whose failure is a harness
defect: start B0-H with `DEPARTURE_FACTS_HOLD_BUNDLE=1`, or no spare is possible.
After the root-cause record exists, run `DEPARTURE_FACTS_SPARE_HEAD=<40-hex head>
DEPARTURE_FACTS_SPARE_ROOT_CAUSE=<record slug> ./tests/local.sh
departure-facts-spare <directory>`. It is one-time: it re-restores the same bundle
once in the held project, runs the gate, the legs and the receipts under
`<report>/spare/`, and tears down (or keeps the run when the hold switch is set and
it failed; close that with `departure-facts-release`). In this default restore mode it
never builds, captures or creates a project. It refuses, with a fixed code and before it is consumed, a bundle
that is not held, incomplete or not the sealed one, a moved project, a spare already
used, a head that is not the supplied head, a dirty tree or a changed path off the
allocation head's list (`tests/support/spare-may-differ.json`), a missing root-cause
slug, a changed image, and any change to a build-only file. When the capture
step itself failed with a harness defect, the same single spare may instead complete the
capture: set `DEPARTURE_FACTS_SPARE_MODE=capture` (`restore` is the default; any other
value is refused as `MODE`; the spare never picks a mode itself). The capture mode needs
the pre-capture anchor (`pre-capture.json`) that the main attempt's stop wrote, and a
project that is stopped, never started again and unmoved since. It redoes the capture
from the start with read-only archive mounts, parks the failed attempt's partial output
under `bundle/failed-capture/`, seals the result as completed by the spare, and then
restores, gates and runs the legs as usual; at a spare head that differs from the allocation head the gate prints `head=spare`
(at the allocation head it prints `head=same`) and measures the 24-hour bound from the
stop. It refuses, with a fixed code and before it is
consumed, a missing or foreign anchor, an existing seal of any kind (a valid main seal
means the restore mode), a running, restarted or changed container, a moved project,
changed build outputs or images, and a stop time that is in the future or over 24 hours
old. It is the same single spare: `spare.json` consumes it in either mode, and a later
failure in either mode goes to the owner. A stop that failed and left containers
running is not admitted, and neither is a seal that does not verify: both return to the
owner. When the repair
touches `departure-facts-transport.mjs` or `departure-facts-departure.mjs`, the
root-cause record must name that file and say why the spare's observation is
unaffected. A root-cause record that finds the bundle's content wrong ends the
round: the remedy would be a rebuild, which the spare is not, so no spare is run.

Development: the owner guard is `tests/support/departure-facts-owner-guard.mjs`
(pattern of `incoming-owner-guard.mjs`; it re-checks the manifest, the allocation
token and the worktree head before every phase); capture, restore and the gate are
`tests/support/departure-facts-snapshot.mjs`; the phase runner is
`tests/support/run-departure-facts.sh`. The lifecycle cases run against stubbed
Docker in `tests/support/departure-facts-lifecycle.test.mjs`, part of
`npm run test:transfer-helpers`.

The build runs `tests/browser/departure-facts.spec.mjs` in the browser image
(selected by `DEPARTURE_FACTS=1`; the build suite lists on a bare host with
`DEPARTURE_FACTS=1 npx --no-install playwright test --config
tests/playwright.config.mjs --list`). The legs and the restore observation run in
the test image through `tests/support/departure-facts-run.mjs`, started by the host
slots `departure-facts-build.mjs` and `departure-facts-leg.mjs`. The traced MOOver
step table and the differences table are in
`tests/support/helpers/departure-facts-steps.mjs` and are printed in the merged
`receipts/receipt.md`. The launcher's own stubs live in
`tests/support/departure-facts-stubs/` and are used only with
`DEPARTURE_FACTS_SLOT_STUB=1`.

### Bumping the reference PDS

Every sandbox PDS runs the image the pinned AiaB revision ships. The staged
profiles' `pds1` runs that image plus exactly the committed port of atproto
#5831 (four compiled files; see
[PROVENANCE](../tests/atmosphere/PROVENANCE.md)). On every PDS, `tests/support/start-pds.mjs` is mounted at
`/app/services/pds/start-pds.mjs`, so it imports the image's own
`@atproto/pds` from `/app/node_modules`, not Entryway's. They run as user
`0:0`: the image declares no `USER`, and the sandbox configurator writes the
mode-0600 service configuration as root (the same reasoning as
`tests/atmosphere/stacks/late-cutover-pds.yaml`). A developer bumps it when a new AiaB release exists; no scheduled job does this.

Live preparation fails closed on drift (`tests/atmosphere/pds-release.mjs`):

- `tests/atmosphere/prepare.sh` requires the record's image to equal the image
  in the pinned checkout's `compose/pds.yaml`.
- `./tests/local.sh prepare` requires the pulled image's `/app/package.json` to
  pin the record's `@atproto/pds` version.
- With `ENTRYWAY_LATE_CUTOVER=1`, `./tests/local.sh prepare` also builds the staged
  image and requires it to differ from the recorded image in exactly the four
  patched files (`tests/atmosphere/stage_image.py`; containers are created and
  exported, never started). `npm run test:stage-image` runs that comparison's
  native Python tests (a separate CI step; the containerised contracts image
  has no Python).
- `./tests/local.sh up` requires every PDS container (`pds1`, `pds2`, `pds3`,
  and `pds-history-c` when present) to run the recorded image, except that the
  late-cutover `pds1` must run the staged image, and the
  `@atproto/pds` version read from each container's `/app/package.json` to be
  identical and equal to the record. `/xrpc/_health` is not compared: the image
  reports its wrapper's distribution string (`0.4.x`), not the library version.
  The overlay does not touch `/app/package.json`, so the staged `pds1` reports
  the recorded version too.

The native tests cover only the pure parts (parsing, comparison, version
normalisation) in `tests/contracts/pds-release-drift.test.mjs`; the checks
above need Docker and the pinned checkout and run only in live preparation.

Checklist:

1. Set `tests/atmosphere/PIN` to the release commit and update the revision and
   version in `tests/atmosphere/PROVENANCE.md`, this guide and the stub SHA in
   `tests/support/incoming-isolation.test.mjs`.
2. Update `tests/atmosphere/pds-release.json` from that revision's
   `compose/pds.yaml` image (exact reference and digest), the `@atproto/pds`
   version in `/app/package.json` of the image and its `ENV` facts. Live preparation
   compares the record with the pinned revision's `compose/pds.yaml` and the
   image; the native test checks the record only against the files committed
   here.
3. Set `@atproto/pds` in `package.json` to the recorded version
   (`tests/contracts/pds-release.test.mjs` checks it).
   The root also pins `@atproto/jwk-jose` to the version the issuer was resolved
   with, so the PDS's newer copy stays inside the PDS subtree; re-check or
   remove that pin when the issuer is upgraded
   (`tests/contracts/dependency-graph.test.mjs` checks the graph).
4. Re-apply the [atproto #5831](https://github.com/bluesky-social/atproto/pull/5831)
   port on the new PDS version: port it to the new `@atproto/pds` tag, replace
   `tests/support/pds-stage/entryway-stage-incoming.patch`, and update
   `stage.json` (revision, version, port head and tree, patch hash, overlay
   hashes) and the PROVENANCE entry. The patch must apply to the tag cleanly: a
   non-clean `git apply --check` stops the bump until the port is reviewed
   again. The Dockerfile's self-check (the transpile step must reproduce the
   new image's own bytes for the unpatched sources) must also pass; if it does
   not, stop and decide how the files are built.
5. Re-derive facts that depend on the PDS version (environment defaults,
   helper names, KEM key behaviour).
6. From 0.6.2 on, check the PDS `dns.Resolver` handling before relying on it.
7. Run every live group (`journeys`, `migration`, `incoming`, `registry`,
   `faults`) and the staged profile.
8. Keep `tests/contracts/pds-version-mentions.test.mjs` green: update or remove
   the allow-list entries whose version or mention the bump changes.
9. Re-check AiaB's documented backup rule that `tests/support/departure-facts-snapshot.mjs`
   relies on (back up `state/` and the matching Docker volumes together, while stopped;
   restore them together) and that `sandbox up` still leaves an unchanged registry
   verifier policy on a restored project.

## What the migration fixture proves and does not prove

It prepares a synthetic external source, verifies the destination owner's email,
pauses after authority handoff and repository import, restarts Entryway between
steps, completes and checks the result with browser OAuth. It uses private source
fixture APIs and assumed recovery custody. It does not prove migration from an
arbitrary live provider or compliance with the complete public migration contract.

Public-protocol migration remains a separate release gate. Acceptance uses normal
account credentials and public endpoints, preserves DID/repository/blob state and
allows sign-in after transfer, without operator database edits or fixture private
keys. A particular migration tool/version is not required; record versions for
reproducibility if tools are used. Reference PDS containers remain unchanged.

Cover standard PLC confirmation, signature and publication with different source
and destination emails. Destination email proof establishes login binding, not an
extra DID-ownership mechanism. Retain standard endpoint authentication and
service-auth scope/audience checks. Separately cover whole-PDS joining with imported
DID/email associations and retained valid PLC rotation authority. Custody cases
must distinguish repository signing from rotation authority, optional user keys
from operator offline recovery, and ordinary departure from uncertain-write
reconciliation. Valid destination keys may replace former host authority without
separate operator approval. Independent exit requires independently usable
user-authorized rotation authority and available data; do not infer it from an
operator-only offline key. These are pending product acceptance cases, not claims
about the current synthetic suite.

## Operator onboarding and shared-authority coverage

Every sandbox enrolls its hosts through the operator CLI (`registry-enroll`,
the end of `up`), so the stage, check, attest, associate and enable sequence
runs before any journey, and the [registry gates](#registry-gates) cover
placement, mode change and credential rotation on the enrolled hosts. Existing-PDS
conversion must still reject effective association before the PDS applies the
supplied configuration and passes live DID, issuer and authenticated callback
checks, and preserve the approved account and custody rules; the harnesses do
not establish a supported conversion procedure.

Distinguish loss of one replica from loss of the whole shared authority. Record
which login, refresh, signup and delegated operations fail, which already-issued
token operations remain PDS-local, and the checks/expiry that bound any continued
access. Existing profile cases do not prove blanket PDS availability. Isolated
Entryway deployments need no inter-Entryway federation or discovery-router suite;
standard public protocol discovery and migration acceptance remain required.
Conversion qualification remains later work, not an additional
database/deployment-foundation implementation claim. Transfer of an account
between hosts by the registry is likewise not covered by the registry gates.

## Acceptance groups

1. ePDS login behaviour: signup/returning OTP, account selection, session expiry,
   fresh authentication, consent and recovery.
2. Protocol: discovery, PAR, code/refresh, PKCE/DPoP, revocation and applicable XRPC
   contracts against the reference PDS.
3. Migration: public protocol compliance, internal and external movement, repeated operations,
   interruptions, empty repositories and outward portability.
4. Fleet: add, placement exclusion during drain, transfer and retirement.
5. Operations: mail delivery, backups/restores, signing custody and reconciliation.

The imported browser lifecycle suite includes an explicitly unresolved requested
identity/fresh-login scenario. A passing characterisation test can record an open
risk. Do not count it as product parity. Existing access tokens may remain usable
until expiry after grant revocation; the imported immediate-write test does not
measure the complete expiry interval.

## Reporting validation

Report runs in PR checks, comments or the final handoff with source revision,
command, sandbox/dependency versions, actual result and unrun groups. Retain failed
results when a later attempt passes. Keep raw logs, screenshots, inventories and
execution ledgers in ignored `tests/artifacts/`, not in versioned design docs.
Never put captured OTPs, access tokens, private keys or generated runtime
configuration in public reports. Historical spike reports establish provenance only.
Keep design rationale in the existing domain guides and operator-facing release
notes in [Changesets](../RELEASING.md), not routine test or scanner output.

## Development: automated CI checks

The image smoke check (`tests/support/container-smoke.sh`, CI job `image`) runs the
shipped image alone in containers with plain Docker, with no PDS and nothing on the
host. It is the one live check outside Atmosphere in a Box.

Contributors maintain the actual job commands in `.github/workflows/ci.yml`.
Formatting, lint, syntax, types, architecture, schema, build, unit and lifecycle
checks each have a visible step. Integration runs browser before contracts,
then migration, the declared moderation-gap assertion, recovery/crash/authority
checks and resilience last. The separate `incoming` job runs the public incoming journey, then its failure and restart cases, in its own sandbox on every PR. The `registry` job, between `integration` and `incoming`, runs placement, mode change and credential rotation in its own sandbox on every PR, in that order (see [registry gates](#registry-gates)). The `checks` job also runs `test:registry-transport` after the build. Database contracts are partitioned by the single inventory in
`tests/support/database-domains.mjs`. Assign every database contract file to one
domain, including co-located feature tests. CI derives its matrix from that
inventory: each domain runs both SQLite and PostgreSQL in an isolated sandbox;
the PostgreSQL application profile is a separate required matrix shard. The
stable `databases` aggregate fails unless inventory and every shard succeed.
For a focused reproduction run `DATABASE_DOMAIN=identity ./tests/local.sh
fresh-group database-contracts` (substitute an inventory domain). Both dialects
run and the separate PostgreSQL profile also runs. After an existing `up`,
`DATABASE_DOMAIN=identity ./tests/local.sh database-dialects` runs just the two
contract dialects. Unset `DATABASE_DOMAIN` for the complete local suite; a focused
pass is not the full gate. Invalid domains fail before provisioning. Reports
include domain and backend in their names. Each
deployment profile runs as its own parallel matrix job, `profiles (<profile>)`.
It uploads only the receipt files the aggregate assertion reads, and the
`profiles (assert all receipts)` job downloads them and asserts all three. In
the multi-node profile `worker-takeover` runs beside `journey` and
`cross-node-signin`, before any fault step. These gates do not close the pending
public migration or moderation requirements.

Contributors reproduce basic checks directly from the repository root:

```sh
npm ci --ignore-scripts
npm rebuild better-sqlite3 esbuild
npm ci --ignore-scripts --prefix scripts/lint
npm run hooks:install
npm run test:hooks
npm run format:check
npm run lint
npm run check
npm run typecheck
npm run check:architecture
npm run test:architecture
npm run schema:check
npm run build
npm run test:unit
npm run test:incoming-reconciliation
npm run test:registry-transport
npm run test:ci-lifecycle
npm run test:stage-image
```

Svelte SSR entries are compiled into `dist/ssr` by `npm run build`; the same
build runs in both service and browser images. `npm run typecheck` also runs
Svelte type and accessibility diagnostics, while lint and formatting include
components. Run the build before contract tests that load these renderers.

ESLint and Svelte checking dependencies remain isolated under `scripts/lint`; these checks need no
AiaB or Docker daemon. Script-disabled installation suppresses automatic lifecycle
scripts, including Lefthook's hook installation. The explicit rebuild runs the
reviewed native setup for better-sqlite3 and esbuild only. Do not run a plain root
`npm install` or `npm ci`: upstream may rename an existing hook. For dependency
updates use `npm install --ignore-scripts`, then run the explicit rebuild above.

`npm run hooks:install` installs the Entryway pre-commit launcher explicitly.
It refuses an existing custom pre-commit hook or any configured `core.hooksPath`;
resolve the conflict manually, preserving any hook you need, then retry. It never
chains or renames hooks. Re-running it with the unchanged Entryway launcher is
safe. The launcher fails if the local Lefthook binary is missing. It invokes the
shared `entryway-checks` Lefthook jobs rather than the special `pre-commit` runner,
which otherwise hides partially staged changes with a stash. Both jobs inspect
the working tree, not the staged snapshot: unstaged edits can cause a failure
or mask a staged problem. They do not fix, stage or stash files. CI remains the
authoritative check of committed content.

For live jobs, select unique owned runtime and report directories before running
the individual `tests/local.sh` commands shown in the workflow:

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
# Run the desired live gates, then always clean up, including after failure:
python3 scripts/ci-ownership.py cleanup "$CI_OWNERSHIP_MANIFEST"
```

Every live job registers its project before provisioning. Child profiles register in
the same manifest; the `always()` cleanup step validates all identities, enables
all Compose profiles and checks for remaining project-labelled resources. It
never prunes the daemon. Failed gates remain failed even when cleanup succeeds;
cleanup failure also fails the job. Retry with the same manifest and context.

GitHub-hosted jobs explicitly select `ENTRYWAY_DOCKER_CONTEXT=default`, using the
runner's standard Docker daemon; no rootless installation is needed. Local runs
default to rootless. Both paths validate the endpoint before use, unset
`DOCKER_HOST`, record the selection and refuse a changed cleanup context. Checkout
uses the event's default revision, including the PR merge ref and merge queue.
Actions are pinned, permissions read-only and jobs bounded by timeouts.

Commands and gate results remain visible. Runtime diagnostic payloads and access
JSON stay private. Controllers publish phase names and exit status; the summary
filter publishes repository-declared literal test names, counts and fixed diagnostic
codes for Docker, assertion and timeout failures, never assertion values. Nested
profile controllers are not filtered a second time. Raw reports are never uploaded. Inspect
private reports locally for detailed failures. Lifecycle fixtures use fake Docker
natively; they do not establish hosted-runner compatibility.

### Development: native incoming checks

Contributors changing incoming test infrastructure run the same stock mail poller
used by the live phase, its managed I/O helper and the access-projection tests:

```sh
npm run test:incoming-helpers
npm run test:transfer-helpers
npm run build
npm run test:unit
npm run test:incoming-reconciliation
npm run test:ci-lifecycle
```

`test:transfer-helpers` runs the offline managed-return and incoming guard,
isolation, projection, controller, fault and secret-input tests under
`tests/support`.

The explicit helper script covers `mailpit.test.mjs`, `stock-plc-mailpit.test.mjs`,
`incoming-public-io.test.mjs`, `incoming-journey.test.mjs` and
`tests/atmosphere/project-incoming-access.test.mjs`.
The native CI checks job runs it separately: helper files are not contract-discovered.
The unit allowlist includes incoming storage, admission, handoff and composition.
The separate native CI script `test:incoming-reconciliation` runs fresh-process
reconciliation with normal Node isolation: the shared unit runner uses
`--test-isolation=none`, which forked workers inherit and cannot use.
Reconciliation invokes its child-worker fixture;
that fixture is not separately discovered or executed twice. No live stock test is
added to the native unit allowlist.

PostgreSQL cases skipped unless `CONTRACT_DATABASE_BACKEND=postgresql` are an outstanding
managed validation gate, not a native pass. For the final managed phase, prepare
and start an owned sandbox, run `./tests/local.sh database-dialects`, then run the
incoming storage/admission/composition contracts inside its managed
test container with `CONTRACT_DATABASE_BACKEND=postgresql` and that sandbox's
`CONTRACT_DATABASE_URL` supplied through the managed environment. The restart
child fixture is SQLite-specific; it does not establish PostgreSQL restart coverage.
Run `./tests/local.sh incoming-public-mechanisms` separately
for stock runtime evidence. Do not invent a host database URL or report these
commands as executed from native CI alone. The [public journey](../tests/flows/incoming-public-migration.md)
checks the chosen repository shape, activation and post-move access. Additional qualification
under the [accepted C4 contract](incoming-migration.md#c4-client-managed-migration-contract-accepted)
remains outstanding (see [incoming migration targets](#incoming-migration-targets)):
authorization and refusal across every pending-arrival activation entrypoint,
an interruption during provisioning, and cleanup of an abandoned published handoff. The
[failure cases](#public-incoming-failure-cases) cover a lost `createAccount` response, a
restart between admitted steps, a destination already hosting the handle or DID, and a
source PLC head change before handoff submission or before creation. A lost lease is
covered only in part, by contract tests: a stale owner is refused, but the current
owner completing the move is not shown. Preserve canonical
identity/custody, placement, saved-user binding, backend-state and durable-owner
checks; do not require the abandoned final-source certification or global write
barrier as a prerequisite.

## Feature tests and operational evidence

Contract discovery executes both `tests/contracts/*.test.mjs` and recursively
co-located `src/features/**/*.test.mjs`, once and sorted, with a shared JUnit report.
It does not discover helper tests under `tests/support`, so run those explicitly with
`node --test` when a helper changes. See the rule in
`tests/support/discover-contracts.mjs`. Run browser before contracts in a fresh
project: real contracts require the verified account created by the browser journey.
Pure diagnostic unit runs use `npm run test:unit` natively and do not need that
fixture.
Browser email-proof tests must obtain the recipient's visible code from Mailpit
message content; reading the database outbox's full token hides missing challenge
context. Verify the hidden selector is retained and that wrong codes or selectors
are rejected. Better Auth sign-in OTP remains a separate flow.

The application images are project-scoped. Source changes require rebuilding the
selected runtime/test/browser images; test results from an older image cannot
validate current files. AiaB runtime networks intentionally have no registry
egress. Lockfile updates and dependency installs run natively with registry access,
not in the application runtime.

Operational controllers validate the selected manifest/project, share the
consumer migration lock, use bounded waits and restore only owned services and
keys on exit. Fresh authority fixtures belong to the current project. Database
backups and private signing configuration remain in ignored private volumes.
Reports include candidate source/build digests, image identities and redacted
named-case results under ACCEPTANCE_REPORT_DIR.

`interop-profile` retains its raw exit 2 for required moderation coordination.
`all` records that result and independently asserts that the only failure is the
predeclared missing-moderation finding before proceeding. Any other profile
failure blocks equivalence. A passing restructuring equivalence run does not
mean the product profile passed or that release requirements are complete.

The final reviewed candidate runs `TMPDIR="$HOME/temp/tmp"
KEEP_FAILED_SANDBOX=1 ./tests/local.sh fresh`. All probes run before
that disposable project's cleanup, with resilience last. The backup/rotation
checks establish bounded local restoration, not off-site/full DR, zero-downtime
key overlap, existing-refresh continuity or production acceptance.

## Database and deployment verification

The Drizzle ORM `1.0.0-rc.4` foundation has fresh SQLite/PostgreSQL adapters and
shared contract fixtures. Focused checks cover authority rollback, provider
persistence and contention across independent PostgreSQL connections. Configuration
contracts accept either backend for single-node operation, require PostgreSQL for
multi-node mode, and reject multi-node SQLite.

The harness includes a separate Entryway PostgreSQL service, dual-dialect
`database-contracts`, and a one-node `database-profile` for actual-main OTP login,
restart and pg_dump/restore. [Database configuration and contracts](database.md)
describes reproduction and receipt contents. These single-node checks do not
establish worker takeover or multi-instance availability.
[Shared operation ownership](shared-operations.md) adds account, migration,
recovery, mail and authentication contracts, including separate PostgreSQL worker
processes. [Deployment profiles](deployment-profiles.md) exercise readiness/draining
and actual application replicas. The [credential-lifetime defect](implementation-assessment.md#known-limits)
remains unfixed; passing suites do not erase its earlier failure.

Repository lifecycle entrypoints default to rootless Docker locally. The explicit
hosted exception and context validation are described in the development section
above. Historical results without context provenance do not establish rootless
acceptance.

The revised real process-crash drill runs two modes. `before-pds` uses the default
120-second operation lease with a 150-second bounded recovery wait; `after-pds`
sets `OPERATION_LEASE_MS=15000` with a 45-second bound (lease plus 30 seconds),
so only `before-pds` is default-lease recovery evidence. Both use a 360-second browser-case deadline and a
420-second controller command deadline. It never edits persisted leases. Operator
recovery follows verified old Entryway exit/removal and a full stop/restart of the
affected unchanged PDS, then operation-specific observation. Pending desktop/narrow
screenshots and saved identity/target assertions precede approval. Separate worker
contracts use an explicitly declared two-second fixture lease and controlled HTTP
transport; their proof scope differs from the real PDS/browser drill.

The [implementation assessment](implementation-assessment.md) distinguishes the
implemented foundation from remaining work. Database verification uses fresh
state without old-schema upgrades; product account migration and existing ePDS
conversion remain separate required journeys. Preserve the existing tests and
their known moderation blocker alongside the deployment-profile gates.

## Internal operator custody observation

A privileged operator with access to the owned sandbox may refresh one DID's
public custody evidence using the existing Entryway composition. No administrative
HTTP route exists for this operation. Run it in the managed application container
with its existing configuration and database, after rebuilding the current source:

```sh
compose build entryway
compose run --rm --no-deps entryway \
  node tests/support/refresh-custody-observation.mjs "$DID"
```

Container/configuration access is the operator privilege boundary, as for the
other managed operator probes; this command is not available to browser users.
The command accepts exactly one PLC DID and prints only its DID, observation ID
and head CID. It uses the configured directory's validated audit evidence and
retains its trust/provenance limitations. `custody-observe` admission rejects
conflicting pending work before directory access and never clears uncertain
external attempts. A departed DID need not have a local account: observation
records public authority only, without restoring login access or mutating an
account. There is no fleet-wide scan or automatic retry.

## Bounded public PLC qualification

After `up`, rebuild `browser` and explicitly run in the owned sandbox:

```sh
compose run --rm --no-deps -e PUBLIC_PLC_QUALIFICATION=1 \
  -e PUBLIC_PLC_DESTINATION=https://pds3.atmosbox.test \
  browser node --test tests/contracts/public-plc-qualification.test.mjs
```

The destination URL above is the independent stock PDS declared by the sandbox
fixture stack. The case creates its source through browser signup and Mailpit,
sets a normal password, adds a user key through public PLC confirmation/signing,
and prepares the destination with a source-issued, method-bound service token.
Destination email differs from source email. It submits destination recommendations
without former-host authority and checks exact directory CID/keys and source
signer rejection. It uses neither SQL nor private fixture APIs. This is bounded
identity qualification, not repository/blob migration or destination activation.
The case is opt-in because ordinary test containers do not contain a browser.

Operators and contributors can run `SANDBOX_PROJECT=hypercerts-entryway-registry-test ./tests/local.sh registry-bootstrap` after preparing and starting a dedicated sandbox. This exercises two bootstrap nodes through the sandbox's verified TLS gateway, restores the normal ingress and PDS afterward, and uses a new disposable PostgreSQL database. Never point this test at a shared sandbox. The bootstrap fixture reads and writes its own `bootstrap-registry-keyring.json`, `bootstrap-registry-targets.json` and `bootstrap-health-contacts.json`, so the sandbox's main Entryway keeps its enrolled keyring; the run prints `main-keyring=unchanged` (a digest comparison, never the key) or fails.

The stock-PDS sandbox gives each PDS a separate configuration volume containing only its own runtime secrets and a distinct inbound callback token. The Entryway global administrator secret is not mounted into a PDS container. The pinned PDS constructs an Entryway admin client, but the inspected runtime does not establish an initiating admin callback; supplying a token does not demonstrate that it is sent or accepted.

`./tests/local.sh fresh-group cross-entry-managed-first` runs a one-off
managed-first cross-node admission test on a disposable two-node PostgreSQL
profile. It recreates the primary with a test-only barrier, so it must run alone;
the wrapper restores the primary on exit. The signup is on pds2 and the managed
destination must be pds1, the only origin intercepted by the barrier. After the
managed freeze, the previously verified owner receives 403 `ArrivalProofRequired`
on incoming preparation from the replica. The test checks that the pending managed
owner and surrounding state remain unchanged before release, then checks the winner.

Registry fixture profiles can be exercised in separate disposable projects with
`./tests/local.sh fresh-group registry-stock-check` (fresh bootstrap authority,
stock PDS authenticated outbound checks and disabled association of the passing
revision) and `./tests/local.sh fresh-group registry-operator`
(full serving transition before operator checks). Both use the
verified sandbox origin. The
bootstrap fixture remains available as `fresh-group registry-bootstrap`.

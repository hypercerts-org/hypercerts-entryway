# Local acceptance plan

Use this plan to run the local acceptance checks against the managed Atmosphere in a Box (AiaB) sandbox. These checks verify the current sandbox behavior and do not cover every outstanding requirement listed in the [acceptance plans](README.md).

## Prerequisites and sandbox modes

Install Docker with Compose v2 (`up --wait` support), Deno 2.8.3, Node 26, Git, Python 3, Bash, and `flock`.

Runtime services and browser clients run inside Atmosphere in a Box with private DNS and TLS, and Mailpit captures sandbox SMTP. No host port or DNS changes are required.

### Disposable runs with `fresh`

Run `./tests/local.sh fresh` for a clean, repeatable acceptance pass. It launches five parallel disposable sandboxes so groups run without sharing state, while steps inside each group run in order.

Each group clones pinned AiaB into a unique temporary directory, selects an automatic subnet and unique project name, runs its steps, and removes its project and volumes on cleanup. Reports and group logs stay under `tests/artifacts/<run>/<group>` (with `<group>.log` alongside each group directory under `tests/artifacts/<run>/`). Set `KEEP_FAILED_SANDBOX=1` to keep a failed sandbox for inspection.

The following table lists the five parallel groups run by `./tests/local.sh fresh`.

| Group       | Ordered steps                                                           | Coverage                                                                            |
| ----------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `incoming`  | `incoming-public-journey`, `incoming-public-failures`                   | Matches the per-pull-request `incoming` CI job                                      |
| `journeys`  | `browser`, `contracts`, `resilience`                                    | Browser journeys, Node contract integration, and outage resilience                  |
| `migration` | `migration`, `interop-acceptance`                                       | Synthetic external migration and interop profile check                              |
| `registry`  | `registry-placement`, `registry-mode-change`, `registry-rotation`       | Matches the per-pull-request `registry` CI job                                      |
| `faults`    | `plc-recovery`, `process-crash`, `managed-recovery`, `authority-drills` | Provisioning reconciliation, crash recovery, managed recovery, and authority drills |

Only the disposable `fresh` and `fresh-group` commands remove their own volumes during cleanup.

### Persistent debugging sandbox

For persistent debugging, run `./tests/local.sh prepare` followed by `./tests/local.sh up`. Preparation downloads Deno dependencies, and image builds install pinned npm packages.

The default persistent project is `hypercerts-entryway`. Its network is project-scoped, and `prepare` selects the subnet automatically; the manifest holds a fallback subnet, while the CLI override governs generated state.

Run `./tests/local.sh down` to stop containers while keeping state and volumes. Persistent lifecycle commands never reset existing accounts implicitly.

## Ordered acceptance in one sandbox

Run `./tests/local.sh all` to execute `prepare`, `up`, and nine ordered steps against fresh fixture state in a single persistent sandbox:

1. `./tests/local.sh browser`: runs registration, account settings, managed-PDS move, experience, public browser OAuth, and access lifecycle journeys.
2. `./tests/local.sh contracts`: runs imported Node contract cases, including integration assertions that consume identities created during the browser run.
3. `./tests/local.sh migration`: runs the synthetic external migration workflow with a fresh fixture source, verified destination owner, custody handoff, journal pauses and restarts, target checks, and post-migration OAuth.
4. `./tests/local.sh interop-acceptance`: runs `interop-profile` (which exits 0 when the moderation route exists) and verifies its output before continuing. The route still needs lifecycle validation, which `registry-existing-pds` covers.
5. `./tests/local.sh plc-recovery`: runs five provisioning reconciliation cases.
6. `./tests/local.sh process-crash`: kills the signup process before and after PDS success, then checks same-DID reconciliation.
7. `./tests/local.sh managed-recovery`: runs both managed migration recovery modes (consumed success and rejected-request observe-to-retry upgrade).
8. `./tests/local.sh authority-drills`: runs bounded local authority backup and restore, issuer-only skew, and coordinated key replacement and restoration.
9. `./tests/local.sh resilience`: disrupts Entryway, then restarts the core stack with volumes retained. Run it alone and last to check token and resource behavior during outage, restore service, and verify persistent identity and data.

`./tests/local.sh all` is not a reset command. Revisit a completed fixture with `./tests/local.sh reverify`, or resume a reviewed interrupted migration with `./tests/local.sh migration-resume`. Any failure stops the sequence; manual recovery never runs automatically.

## Incoming migration and local-only targets

Run the `incoming` group alone with `./tests/local.sh fresh-group incoming-public-journey incoming-public-failures`:

- `incoming-public-journey`: moves one fresh account from an independent stock source PDS into Entryway over public endpoints, checking integrity, inventory, PLC state, hosting, post-move email-code sign-in, and OAuth.
- `incoming-public-failures`: checks refused proofs, taken emails, handles, and DIDs, source PLC head changes, a lost `createAccount` response, the pending account, and an Entryway restart between two admitted steps.

Additional acceptance targets run locally via `./tests/local.sh fresh-group` or dedicated subcommands rather than on every pull request. Examples include `incoming-public-shapes` (empty, blob-free, blob-bearing, and multi-collection repositories), multi-node profiles (`incoming-two-node`, `registry-placement-two-node`), late-cutover and mode-change runs (`incoming-late-cutover`, `incoming-mode-change`), and host drain runs (`registry-drain`, `registry-drain-cancel`). For the authoritative target list, exact invocations, and CI coverage, see the [testing guide](../../docs/testing.md), [registry gates](../../docs/testing.md#registry-gates), and [incoming migration targets](../../docs/testing.md#incoming-migration-targets).

## Deployment-foundation checks

After `./tests/local.sh fresh`, deployment-foundation acceptance also runs `./tests/local.sh fresh-group database-contracts` and `./tests/local.sh resilience-profiles`. The `resilience-profiles` target requires all three fresh profiles and rejects missing or single-process-only replica evidence. See [deployment lifecycle and bounds](../../docs/deployment-profiles.md).

## Evidence and boundaries

Store reports and screenshots under `tests/artifacts/`. Keep generated configuration, private credentials, certificate authority (CA) keys, and volume data out of commits.

- **Synthetic external fixture:** The `migration` flow uses a privileged synthetic source adapter and does not test compatibility with `goat` or PDS MOOver.
- **Mailbox delivery:** Earlier browser cases read the test outbox directly, while newer experience cases read Mailpit.
- **Reporting:** Record actual command results in the pull request or final handoff, distinguishing the probe from the lifecycle journeys.
- **Known limits:** Takedowns of records and blobs are kept by the PDS alone, and the [credential-lifetime limits](../../docs/implementation-assessment.md#known-limits) remain open. For coordinated restore, signing-key rotation, and rollback procedures, see [Backup, restore, signing keys, and rollback](../../docs/backup-and-recovery.md).

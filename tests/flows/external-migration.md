# External migration testing for contributors

Use this guide to choose between the public incoming migration flow and the synthetic external migration fixture when testing account moves locally.

## Public incoming migration

For individual arrivals, follow the [public incoming migration flow](incoming-public-migration.md). Individual arrivals require a distinct verified destination email; established whole-server shared-email associations follow a separate contract. The source freeze and private fixture calls used by the synthetic workflow are not prerequisites for an individual move.

Its [failure and restart cases](incoming-public-migration.md#failure-and-restart-cases) include an arrival whose destination email is already held by an existing account: Entryway refuses the arrival and leaves the existing account unchanged.

## Synthetic external migration

The synthetic workflow exercises custody handoff, checkpoint restarts, and verification using a fixture-owned source PDS.

### Prerequisites and fixture topology

Prepare and start a persistent local sandbox before running synthetic migration commands on it:

1. Run `./tests/local.sh prepare`.
2. Run `./tests/local.sh up`.

For tool requirements, sandbox configuration, and cleanup details, see the [testing guide](../../docs/testing.md).

In the synthetic topology, the fixture-owned stock PDS `pds3` serves as the source and managed `pds1` (`cluster1`) serves as the destination. Neither PDS implementation is patched. The source fixture holds synthetic source credentials and exposes private fixture-only commands; these are test harness interfaces rather than production migration APIs, and this fixture does not verify independent public-source migration tools.

### Ordered steps for `./tests/local.sh migration`

Running `./tests/local.sh migration` executes seven steps against a fresh fixture identity:

1. Operator script `prepare` creates a fresh source DID, record, and blob on `pds3`.
2. The browser runs with `EXTERNAL_PHASE=prepare` and verifies the destination email.
3. Operator script runs `run --stop-at=authority-handed-off`.
4. The harness restarts Entryway, waits for health, and runs `run --stop-at=repo-imported`.
5. The harness restarts Entryway, waits for health, and runs `run` to completion.
6. Operator script `verify` checks identity, data integrity, custody, and old-credential denial.
7. The browser signs in and performs an OAuth write and token refresh with the same DID.

### Commands and recovery options

The following table summarizes the synthetic migration commands, their scope, and when to use each one.

| Command                 | Invocation                                                                                        | Purpose and invariants                                                                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `migration`             | `./tests/local.sh migration`                                                                      | Runs the seven-step synthetic workflow on a prepared persistent sandbox with a seeded record and blob                                                                                                                                                                                      |
| `migration-empty`       | `./tests/local.sh fresh-group migration-empty`                                                    | Runs the synthetic workflow in a disposable project with a signed, record-free, and blob-free source repository; verification reads the active target CAR and blob list over public endpoints and confirms the unchanged source-signed commit and empty inventory before the browser write |
| `migration-resume`      | `./tests/local.sh migration-resume`                                                               | Refreshes the browser owner session and resumes normal execution for a paused or failed run left on disk                                                                                                                                                                                   |
| `reverify`              | `./tests/local.sh reverify` or `./tests/local.sh fresh-group migration-empty reverify`            | Checks an existing completed fixture without creating another identity or counting as a fresh migration; for an empty migration, checks the saved cutover receipt and source snapshot, then verifies the browser-written record and current target repository independently                |
| `recover-source-freeze` | `tests/support/external-migration.mjs` operator command (not invoked automatically by `local.sh`) | Inherited operator recovery command for a frozen synthetic source; requires explicit diagnosis and confirmation that ownership, PLC, and source invariants hold before running                                                                                                             |

A paused or failed run remains on disk until resumed or removed. If a run is marked for manual recovery, stop and inspect the saved public error and checkpoint evidence before taking action; `recover-source-freeze` never runs automatically.

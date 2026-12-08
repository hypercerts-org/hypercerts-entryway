# Acceptance plans

Use this index to find the repeatable acceptance commands and flow specifications for the local sandbox. The main repeatable command is `./tests/local.sh fresh`. See the [local acceptance plan](local-acceptance.md) for the ordered gates and the [testing guide](../../docs/testing.md) for setup instructions and limits.

The source code, test harness, and [core design references](../../docs/README.md#core-design-references) work standalone without a sibling Entryway checkout.

## Acceptance flows

The following table lists each acceptance flow, what it verifies, and how to repeat a run cleanly.

| Domain                 | Flow                                                                 | Assertions                                                                                                                                                                     | Repeat strategy                                                                                               |
| ---------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Accounts and access    | [Email OTP and client OAuth](../flows/otp-client-oauth.md)           | Signup, returning sign-in, consent, browser OAuth, expected DID, write, and refresh                                                                                            | Run in a fresh isolated project; ordinary cases generate unique accounts                                      |
| Accounts and access    | [Account and device lifecycle](../flows/account-device-lifecycle.md) | Account settings, email proof, remembered devices, and session and grant controls                                                                                              | Run cases serially with dedicated accounts; do not share operator accounts                                    |
| Identity and PDS fleet | [External migration](../flows/external-migration.md)                 | Synthetic fixture source, custody transition, data integrity, restart and resume, and subsequent sign-in                                                                       | One source identity per project; use `reverify` only for completed state                                      |
| Identity and PDS fleet | [Incoming public migration](../flows/incoming-public-migration.md)   | Independent stock source to Entryway over public endpoints: handoff, integrity, inventory, post-move sign-in and OAuth, and failure and restart cases                          | Fresh accounts per move; journey and failures run per pull request, while shapes and two-node runs are manual |
| Identity and PDS fleet | [Host drain and retirement](../flows/host-drain.md)                  | Six-account drain from `pds1` to `pds2` across an Entryway restart, retirement blockers, retention release, and drain cancellation (`registry-drain`, `registry-drain-cancel`) | Run each target alone in its own disposable `fresh-group` project with `SANDBOX_PROJECT` unset                |
| Runtime and access     | [Resilience](../flows/resilience.md)                                 | Entryway outage and persistent core-stack restart                                                                                                                              | Run last and alone after live browser sessions exist                                                          |

## Test locations and reporting

Unit and contract tests live in `tests/contracts/` and beside feature modules under `src/`. Real browser suites live in `tests/browser/`.

When reporting acceptance runs in a pull request or handoff, record the exact commands run, their outcomes, and the source revision. Raw reports and screenshots stay under the gitignored `tests/artifacts/` directory.

## Scope and limits

The imported fixture scenarios cover local sandbox behavior rather than independent third-party migration tools or production custody operations.

- **Registry gates:** The [registry gates](../../docs/testing.md#registry-gates) verify placement order, drain and unhealthy-host exclusion, real mode changes, and host credential rotation. Locally, `registry-drain` and `registry-drain-cancel` cover host-to-host drain transfers. Converting an existing deployment into a managed registry remains separate work.
- **Incoming migration targets:** The `incoming-public-journey`, `incoming-public-shapes`, `incoming-public-failures`, and `incoming-two-node` targets use this repository's public-endpoint client. See [incoming migration targets](../../docs/testing.md#incoming-migration-targets) for what each target checks, which run on every pull request, and what remains outside current coverage.

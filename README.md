# Hypercerts Entryway

Hypercerts Entryway is an authentication, account management, authorization, and identity service for multiple Personal Data Server (PDS) instances. It moves ePDS email one-time passcode (OTP) login into the PDS Entryway boundary.

This repository is self-contained. Application source, Atmosphere in a Box (AiaB) sandbox orchestration, architecture guides, and test plans live here without requiring a sibling checkout. External repositories and [published Lexidraw designs](docs/README.md#core-design-references) are references only, not runtime or documentation dependencies.

## Start here

The following table points each reader to the primary guide for their task:

| Role | Task | Guide |
| --- | --- | --- |
| Operator | Build the container image, configure PostgreSQL and mail, and deploy locally or on Railway | [Deploying Entryway](docs/deployment.md) |
| Operator | Back up authority and PDS state, restore into isolated storage, rotate signing keys, and roll back releases | [Backup, restore, signing keys, and rollback](docs/backup-and-recovery.md) |
| Operator | Stage, verify, associate, activate, monitor, update, drain, and retire PDS hosts | [PDS registry operations](docs/pds-registry.md) |
| Contributor | Run native checks, manage the local Atmosphere in a Box sandbox, and run E2E suites | [Testing](docs/testing.md) |
| Architect or contributor | Review feature boundaries, port interfaces, authentication flows, and fleet lifecycle | [Architecture](docs/architecture.md) |

## Capabilities and open areas

Entryway runs as one application organized by vertical features, with port/adapter boundaries limited to browser authentication, mail transport, and database persistence. Preserved `.mjs` modules remain owned by their respective features.

- **Database boundary.** Entryway uses Drizzle ORM with fresh schemas and asynchronous operations: SQLite or PostgreSQL on a single node, and PostgreSQL on multiple nodes. For configuration and transaction contracts, see [Database configuration](docs/database.md).
- **Shared operations.** Account and PDS orchestration, operator-verified recovery, mail delivery, and authentication ordering share one coordinated authority boundary. See [Shared operations](docs/shared-operations.md).
- **Deployment lifecycle.** Entryway provides bounded readiness probes, request and worker draining, and repeatable single-node and two-node profile checks. See [Deployment lifecycle](docs/deployment-profiles.md).
- **Open areas.** Independent third-party migration tool qualification, whole-PDS conversion, and complete production qualification remain open. Google and GitHub OIDC login are roadmap items excluded from initial delivery. For current limits, see [Implementation assessment](docs/implementation-assessment.md).

## Prerequisites and quick start

Install Docker Compose v2, Node.js 26, Deno 2.8.3, Python 3, Git, Bash, and `flock` on the host before running local checks or the sandbox.

### Install native dependencies and run checks

Dependency installation, formatting, linting, syntax checks, type checking, builds, unit tests, schema checks, and architecture checks run natively on Node.js 26. Install both the root and `scripts/lint` dependencies first:

```sh
npm ci --ignore-scripts
npm rebuild better-sqlite3 esbuild
npm ci --ignore-scripts --prefix scripts/lint
```

Then run native checks such as `npm run lint`, `npm run typecheck`, `npm run build`, and `npm run test:unit`. For the full CI check sequence, see [Native checks](docs/testing.md#native-checks).

Never start live Entryway or PDS application servers directly on the host. Run all live integration and end-to-end suites through Atmosphere in a Box.

### Run the local sandbox

To execute a repeatable, isolated live acceptance run inside Atmosphere in a Box, run:

```sh
./tests/local.sh fresh
```

The `npm run test:e2e:atmosphere` script is an optional alias for `bash tests/local.sh fresh`; it runs inside Atmosphere in a Box rather than starting the application on the host.

The harness performs these steps automatically:

1. Creates a disposable, pinned Atmosphere in a Box checkout and chooses an automatic subnet.
2. Installs this repository's stack templates, validates access metadata, and builds the container images.
3. Runs the test suites with disruptive resilience checks last, then removes its own Compose project and volumes.

To keep a failed sandbox intact for investigation, set `KEEP_FAILED_SANDBOX=1`:

```sh
KEEP_FAILED_SANDBOX=1 ./tests/local.sh fresh
```

Group reports are written to `tests/artifacts/<run>/<group>` and group logs to `tests/artifacts/<run>`. The `incoming` group runs `incoming-public-journey` and `incoming-public-failures` against an independent stock source over public endpoints, while the separate `migration` group uses a private synthetic source helper; neither group constitutes standard-tool migration qualification. For persistent development sandboxes and selective test commands, see [Testing](docs/testing.md). For repeatable verification plans, see [Acceptance plans](tests/plans/README.md) (historical passes are not current verification).

## Further reading

- [Documentation index and diagram conventions](docs/README.md)
- [Data model and identity custody](docs/data-custody.md)
- [Reuse assessment and source evidence](docs/reuse-assessment.md)
- [Release notes and releases](RELEASING.md)
- [Contributor and agent rules](AGENTS.md)

## Provenance

Reference PDS behavior is grounded in Bluesky's source and Entryway tests; no PDS fork is part of this repository. For source evidence, see [Reuse assessment](docs/reuse-assessment.md).

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Section 4 of the license sets the conditions for redistribution; under section 4(d), a modified version you distribute must include the attribution notices from the [NOTICE](NOTICE) file that pertain to it.

The agent skills in `tests/atmosphere/skills/` are copied from [Atmosphere in a Box](https://tangled.org/kandake.africa/atmosphereinabox), Copyright 2026 Evelyn Osman. The browser OAuth example in `tests/atmosphere/examples/entryway-oauth-web-app/` is adapted from its `examples/vanillajs-oauth-web-app`, and the stack files `tests/atmosphere/stacks/entryway-oauth-web-app.*` and `tests/atmosphere/stacks/entryway-browser-client.*` from its `stacks/vanillajs-oauth-web-app.*`. All of these keep Atmosphere in a Box's Apache-2.0 license.

# Working on Entryway

These rules govern architecture boundaries, runtime execution, review expectations, secrets handling, and documentation for contributors and coding agents working in this repository.

## Product boundaries

This repository is self-contained. Keep source, architecture, and test instructions usable without sibling checkouts. Link the published [Lexidraw diagrams](docs/README.md#core-design-references) for original product-design references, and retain relevant findings in repository-owned documents rather than local prototype paths.

Build a small Entryway for multiple Bluesky reference PDS instances:

- **Pinned reference PDS.** Every sandbox PDS runs the Atmosphere in a Box image recorded in `tests/atmosphere/pds-release.json` unmodified, with no fork or patch. The one exception is the staged test profile, which runs the prebuilt `#5831` staged image (`stagedImage` in `tests/atmosphere/pds-release.json`). Drift is verified across the checks described in [Testing](docs/testing.md). A maintainer bumps the record when a new release exists; no automated job tracks upstream releases.
- **Authentication scope.** Email OTP and ePDS login behavior are in scope. Google and GitHub OIDC are roadmap work excluded from initial delivery.
- **Resilience and database targets.** Scaling, balancing, and failover are in scope for resilience. The database target is SQLite and PostgreSQL through Drizzle ORM `1.0.0-rc.4`: single-node operation supports SQLite or PostgreSQL, and multi-node operation requires PostgreSQL.
- **Implemented foundations.** The asynchronous Drizzle boundary, PDS registry, shared operation ownership, and deployment lifecycle are implemented. For behavior and limits, see [Database configuration](docs/database.md), [PDS registry operations](docs/pds-registry.md), [Shared operations](docs/shared-operations.md), and [Deployment lifecycle](docs/deployment-profiles.md).
- **Compatibility and migration.** Public account migration and existing ePDS deployment conversion remain in scope. Independent migration with existing tools is a release requirement, not an operator-only fallback.
- **Upstream PDS contract.** Use the existing PDS Entryway hooks and XRPC contracts. Do not fork, patch, or replace PDS behavior to make an Entryway test pass (only the staged test profile uses the prebuilt `stagedImage` in `tests/atmosphere/pds-release.json`).

Before changing cross-domain behavior, read [Architecture](docs/architecture.md), [Data model and custody](docs/data-custody.md), [PDS registry operations](docs/pds-registry.md), [Reuse assessment](docs/reuse-assessment.md), and [Testing](docs/testing.md).

## Repository layout and ownership

```text
src/
  features/          One operation, its routes, pages and tests in each feature
  authentication/    Browser proof/session port and Better Auth implementation
  mail/              Sending port, SMTP, templates and durable delivery
  database/          Persistence ports, Drizzle adapters and fresh schemas
  accounts/          Shared account values, validation and proof primitives
  pds/               Concrete PDS clients
  plc/               Concrete PLC clients and authorized signing
  oauth/             Shared concrete protocol/legacy-credential helpers
  http/              Shared credential verification and HTTP helpers
  ui/                Shared rendering, forms and branding
  compose-*.mjs       Explicit feature assembly; no business workflows
  app.mjs            Middleware and route registration
  main.mjs           Startup, workers and shutdown
  config.mjs         Process configuration
```

Follow these ownership and boundary rules:

- **Feature isolation.** A feature owns its operation, HTTP and XRPC handlers, page, and co-located tests. Features never import another feature's internals; composition passes the specific shared operations needed across journeys. Start at the feature named for the change: `admin`, `email-login`, `account-registration`, `account-settings`, `account-deletion`, `handle-change`, `account-recovery`, `oauth-authorization`, `connected-apps`, `external-migration`, or `pds-migration`.
- **Minimal port boundaries.** Keep ports and adapters only for browser authentication, mail sending, and database persistence. Use concrete PDS, PLC, and provider clients rather than extra renamed service ports.
- **Mail and authentication boundaries.** Mail retry and outbox state belong to delivery and database; the transport port sends a fully formed message. Better Auth never becomes the AT Protocol identity model; features receive normalized browser principals, never provider session objects.
- **Naming.** Name tables, database files, and variables for their purpose without project-name prefixes. Preserve names mandated by upstream protocol or provider contracts.
- **TypeScript and preserved MJS.** New TypeScript is strict, uses `unknown` for untrusted input, and defines stable error codes. Preserved `.mjs` files do not claim completed TypeScript coverage; their owner inventory is `docs/source-ownership.json`. Do not add matching domain, port, adapter, and index scaffolding to every feature.
- **Custody and transaction invariants.** The DID is the primary account identity. Keep email claims, identity mapping, and Better Auth schema changes atomic inside the reviewed database authority helper. Support asynchronous transactions without dividing authority changes into separate commits, and never replace a transaction with sequential provider API calls. Shared account facts have one owner; no other feature may mutate a private workflow journal. Keep private signing material in concrete signing closures — never in account objects, pages, logs, or HTTP payloads. Never infer DID ownership from email alone.
- **Pure rules and architecture checking.** Pure rules and state machines must not import HTTP or SQL. The architecture checker inspects non-test `src/` modules (`.ts`, `.mjs`, and `.svelte`)—resolving aliases, static and dynamic imports, and `require`—to reject cross-feature imports and cycles and enforce the three port boundaries. Co-located `.test.mjs` files are currently skipped, so a passing architecture check does not establish feature isolation for tests. The two type-only concrete source-fixture references in external migration and synthetic client composition are explicit test integration exceptions and establish no standard-tool support.
- **Coordination.** Coordinate shared contract, transaction, identity custody, and schema changes with explicit ownership for shared composition and boundary files. Read applicable files under `tests/plans/` and `tests/flows/` before changing behavior.

## Runtime and validation

Run static and unit checks natively, and run live multi-service suites inside containers:

- **Native checks (Node.js 26).** Contributors run dependency installation, formatting, linting, syntax checks, type checks, builds, unit tests, schema checks, and architecture checks natively with Node.js 26.
- **Live suites (Atmosphere in a Box).** Live integration and E2E tests requiring PDS, Entryway, or other services run through Atmosphere in a Box; never start live application servers on the host. Follow [Testing](docs/testing.md). Use a pinned disposable Atmosphere in a Box checkout and repository-owned stack templates, and keep installation and runtime phases explicit.
- **Container smoke exception.** The image smoke check (`tests/support/container-smoke.sh`, CI job `image`) is the one live check outside Atmosphere in a Box; it runs the shipped image alone in containers with plain Docker, no PDS, and nothing on the host.
- **Sandbox hygiene.** Obtain connection information through `sandbox access --json`, and exclude generated secrets from reports. Use Mailpit for sandbox delivery, keep TLS verification enabled, and isolate projects and state. Never stop another worker's sandbox. Local live lifecycle commands default to rootless Docker; GitHub-hosted CI uses the standard `default` Docker context with endpoint validation. Keep commands and safe progress visible in individual workflow steps.
- **Reporting results.** Run tests when a task requests implementation verification or testing. Report what ran, the exact result, and what remains unrun. Historical reports or the presence of a test file are not current passing results. Never mark standard-tool migration complete from a private fixture endpoint or direct database setup.
- **Authoring tests and CI wiring.** Follow [.agents/skills/writing-tests/SKILL.md](.agents/skills/writing-tests/SKILL.md) when adding, refactoring, or wiring tests into database domains, Playwright groups, or CI jobs.
- **Database and schema changes.** Follow [.agents/skills/database-schema/SKILL.md](.agents/skills/database-schema/SKILL.md) whenever adding or altering Drizzle schemas, generating migrations, updating persistence adapters, or modifying database startup and transaction boundaries.
- **Railway verification.** Follow [.agents/skills/verifying-railway-deployment/SKILL.md](.agents/skills/verifying-railway-deployment/SKILL.md) when an operator pastes observations of a multi-node Railway deployment to be checked against the repository; it never runs Railway changes or handles secrets.

## Shared repository and agents

Use separate worktrees and short branches. Give each agent explicit file or domain ownership, accepted contracts, and a bounded outcome. Workers are not alone: preserve others' edits and coordinate shared files.

At least two reviewers inspect changes to public contracts, storage migrations, identity custody, and protocol semantics. Agents may propose policy, but must not silently invent policy to unblock coding. Keep reviews continuous and integrate branches continuously rather than deferring integration.

## Secrets and artifacts

Never commit credentials, session or token dumps, OTP captures, private keys, generated runtime configuration, databases, sandbox state, or browser profiles. Log stable operation IDs and safe error codes rather than request bodies or personal data. Record provenance for imported code, distinguishing reusable code, unfinished implementation, and unresolved integration behavior.

## Release notes and documentation

Add a named Changeset for operator-visible behavior, configuration, or recovery changes, following [.agents/skills/writing-changesets/SKILL.md](.agents/skills/writing-changesets/SKILL.md). Use the managed authoring and status commands in [RELEASING.md](RELEASING.md). Internal refactors, tests, and prose alone do not require a Changeset.

The `Release` workflow on `main` opens a version pull request, and its merge creates and validates the `vX.Y.Z` source tag. Create the GitHub Release from that tag with [.agents/skills/hypercerts-github-release/SKILL.md](.agents/skills/hypercerts-github-release/SKILL.md). Do not hand-edit `CHANGELOG.md` or create a tag. Writing a note does not authorize running the Release workflow, merging its version pull request, or creating a GitHub Release. A release tag publishes candidate container images (the `Candidate images` workflow); publishing does not deploy. Deploying to staging and to production is done by workflows in the private infrastructure repository, and deploying to production needs an approved promotion there. Once the staging deployment workflow is live, a release is promoted only after it passed staging.

Keep lasting design rationale in existing architecture or domain guides. Do not create a separate evidence folder, task-completion reports, scanner triage files, agent ledgers, acceptance tables, generated source or hash inventories, or per-run results. Report validation in PR checks, comments, or the final handoff; keep raw private artifacts in ignored `tests/artifacts/` and working plans local. Preserve source provenance in [Reuse assessment](docs/reuse-assessment.md) or the harness provenance guide (`tests/atmosphere/PROVENANCE.md`).

Database contract work is assigned by the domains in `tests/support/database-domains.mjs`; keep each contract in exactly one domain. Use `DATABASE_DOMAIN=<domain>` for a focused reproduction on both dialects, and run the unfiltered gate for full coverage. A focused pass does not establish the full gate; see [Testing](docs/testing.md).

---
name: writing-tests
description: Write, place, and wire Entryway tests across native unit/contract suites, PostgreSQL database domains, live Atmosphere in a Box (AiaB) suites, and selective CI jobs. Use whenever adding, refactoring, or debugging tests or test harness scripts in this repository.
---

# Writing and Wiring Entryway Tests

Choose the fastest test tier that proves the behavior, keep tests parallel-safe, and wire every new test into the exact discovery, domain, and CI routing tables that own it.

## 1. Choose the right test tier

| Behavior to verify | Where to put it | How it runs locally | How it runs in CI |
| --- | --- | --- | --- |
| Pure rules, routes, state machines, SQLite-backed feature logic | Co-located `src/**/*.test.mjs` | `npm run test:unit` (auto-discovered, parallel) | `unit-tests` |
| Offline cross-module / protocol / storage contracts | `tests/contracts/*.test.mjs` | `npm run test:unit` (auto-discovered, parallel) | `unit-tests` |
| Dual-dialect SQLite + PostgreSQL database contracts | `tests/contracts/*.test.mjs` or `src/**/*.test.mjs`, registered in `tests/support/database-domains.mjs` | SQLite: `npm run test:unit`; PG: `DATABASE_DOMAIN=<domain> npm run test:pg` (no AiaB needed) | SQLite in `unit-tests`; PG in `database-pg` matrix |
| Live HTTP / XRPC / CORS / PDS-interaction checks (no browser DOM needed) | `tests/contracts/contracts.test.mjs` or `phase2.test.mjs` | `./tests/local.sh contracts` (`npm run test:live-contracts`) | `browser-oauth` |
| Real browser DOM, cookies, redirects, Mailpit OTP, accessibility | `tests/browser/*.spec.mjs`, registered in `tests/playwright.config.mjs` | `BROWSER_GROUP=account\|oauth ./tests/local.sh browser` | `browser-account` or `browser-oauth` |
| Dedicated live AiaB multi-service journeys (migration, registry, incoming, faults, profiles) | Dedicated spec/script wired into `tests/local.sh` | `./tests/local.sh fresh-group <step>` | Dedicated parallel CI job |
| Harness, guard, CLI, or lifecycle helper tests | `tests/support/*.test.mjs` or `tests/atmosphere/*.test.mjs` | Explicit `package.json` script (`test:incoming-helpers`, `test:transfer-helpers`, `test:registry-transport`, `test:ci-lifecycle`) | `checks` (fast) or `transfer-helpers` (heavy) |

Default to the top-most applicable row. Never add a Playwright browser spec for pure `fetch()` assertions (CORS headers, status codes, token rejection) — put those in `tests/contracts/contracts.test.mjs`. Never require a full AiaB sandbox for PostgreSQL contract coverage — use `CONTRACT_DATABASE_BACKEND=postgresql` with `npm run test:pg` / `database-pg`.

## 2. Patterns to avoid

### Concurrency and locking
- **Never use a global PostgreSQL advisory lock across schemas.** Always scope transaction advisory locks by `current_schema()` (as in `src/database/connection.ts`), so isolated test schemas execute concurrently rather than serializing across the cluster.
- **Keep unit and offline contract tests parallel-safe.** `npm run test:unit` executes files in parallel across CPU cores (default process isolation, never `--test-isolation=none`). Every test must isolate its temp directories (`mkdtempSync`), SQLite database paths, and PostgreSQL schema names.
- **Set `PRAGMA busy_timeout = 5000` on direct SQLite connections in live tests.** Any live browser or contract test opening `/entryway-data/account-authority.sqlite` via `DatabaseSync` while Entryway is running must configure `busy_timeout`.
- **Serialize live suites sharing one sandbox SQLite DB.** Keep `--test-concurrency=1` in `tests/support/run-contracts.mjs --live` and default `workers: 1` in `tests/playwright.config.mjs` (parallelism comes from isolated sandboxes per job, not concurrent writers against one SQLite file).

### Browser specs and deduplication
- **Do not duplicate full signup / Mailpit OTP setups in new spec files.** Extend an existing spec in the right group (for example, add consent-skip permutations to `tests/browser/consent-map.spec.mjs` rather than creating a separate spec file).
- **Keep browser groups balanced and self-contained.** `accountBrowserSpecs` (`BROWSER_GROUP=account`) and `oauthBrowserSpecs` (`BROWSER_GROUP=oauth`) run in separate sandboxes; never assume a spec in one group sees accounts created by the other group.

### Atmosphere in a Box (AiaB), staged PDS, and snapshots
- **Use the pinned `aiab` Go CLI (`tests/atmosphere/aiab-bin.sh`), never Deno or `git clone`.** Honor `AIAB_BIN` in test stubs and CI.
- **Use the digest-pinned `stagedImage` in `tests/atmosphere/pds-release.json` for `ENTRYWAY_LATE_CUTOVER=1`.** Never add local PDS Dockerfiles or `docker export` patch builders; keep stock PDS hosts on the unmodified reference `image`.
- **Wait for `profile-ingress` readiness after restarting Entryway in profile stacks.** `profile-ingress` polls `/_readyz` on a 1-second interval, so Docker's `entryway` healthcheck can pass before `profile-ingress` marks the node ready. Query `/__profile/nodes` (as `wait_profile_ingress_ready` in `tests/local.sh` does) before sending traffic through the ingress.
- **Keep Golden Base Snapshots (`tests/support/sandbox-snapshot.mjs`) strictly local-only.** Never cache or upload sandbox `state/`, Docker volumes, or private CA keys in CI caches or artifacts. When testing snapshot restore, verify zero project containers remain before modifying volumes and rebind run-specific report mounts (`ACCEPTANCE_REPORT_DIR`).
- **Scope shared Docker image tags to the invocation (`run_id`)** in parallel runners so concurrent worktrees never overwrite each other's images.

### Security and CI hygiene in test scripts
- **Avoid TOCTOU filesystem races (CodeQL `js/file-system-race`).** Do not check `existsSync(path)` before reading/writing the same path; open directly with a file descriptor (`openSync(path, O_RDWR | O_NOFOLLOW)`) and handle `ENOENT`.
- **Avoid bare-PATH subprocess calls in Node scripts (Sonar `S4036`).** Prefer Node built-ins (`renameSync` over `mv`); when shelling out to `git`, `docker`, or `tar`, resolve absolute paths from fixed directories (`/usr/bin`, `/bin`, `/usr/local/bin`) with optional `ENTRYWAY_*_BIN` overrides.
- **Guard every command inside bash `||`-chained subshells.** Bash disables `set -e` inside `( ... ) || return 1`; attach explicit `|| exit 1` to `curl`, `tar`, `chmod`, and `mv` inside such subshells.
- **Preserve exit codes across CI log pipes.** Any CI step piping test output through `scripts/ci-summary.py` must set `shell: bash` and `set -o pipefail` so a failing test cannot be masked by a zero exit from the summary filter.
- **Keep the Tier-1 `checks` job fast (~1–2 min).** `checks` gates every live and PostgreSQL CI job. Keep fast static, build, and smoke checks in `checks`; place multi-minute native test suites in parallel Tier-2 jobs (`unit-tests`, `transfer-helpers`) that feed `ci-gate`.
- **Never use `${{ runner.temp }}` inside job-level `env:` in `.github/workflows/ci.yml`.** Export temp paths to `$GITHUB_ENV` inside a step using `$RUNNER_TEMP`.

## 3. Wiring checklist for new tests

Before opening a PR that adds or moves a test file, verify every applicable registration:

1. **Offline unit / contract test (`src/**/*.test.mjs`, `tests/contracts/*.test.mjs`):**
   - Auto-discovered by `tests/support/discover-contracts.mjs` into `npm run test:unit`. No registration needed unless it is live-only (`liveContracts` / `defaultLiveContracts`) or runs in its own isolated npm script (`isolatedContracts`).
2. **PostgreSQL database contract:**
   - Add the file to **exactly one** domain in `tests/support/database-domains.mjs`.
   - `scripts/ci-changes.mjs` derives contract-file → PostgreSQL domain routing directly from `databaseDomains`, so `database-pg` picks it up automatically.
   - Verify locally with `DATABASE_DOMAIN=<domain> npm run test:pg` and `npm run test:ci-lifecycle`.
3. **Browser spec (`tests/browser/*.spec.mjs`):**
   - Add the filename to `accountBrowserSpecs` or `oauthBrowserSpecs` in `tests/playwright.config.mjs` (or its dedicated env selector if it is a standalone journey).
   - Verify `scripts/ci-changes.mjs` routes changes to the spec (and the `src/features/` code it covers) to the matching CI job (`browser-account`, `browser-oauth`, `registry`, `incoming`, `migration`, or `faults`), and add a regression assertion in `tests/support/ci-changes.test.mjs`.
4. **Helper / harness test (`tests/support/*.test.mjs`, `tests/atmosphere/*.test.mjs`):**
   - `discover-contracts.mjs` does **not** scan `tests/support/` or `tests/atmosphere/`. Add the file to the appropriate script in `package.json` (`test:incoming-helpers`, `test:transfer-helpers`, `test:registry-transport`, or `test:ci-lifecycle`), and update `tests/support/ci-lifecycle.test.py` if it asserts explicit script membership.
5. **New CI job or matrix entry:**
   - Wire `needs: [changes, checks]` (and `build-images` if it runs AiaB), add a fail-closed selector output in `scripts/ci-changes.mjs`, add the job to `ci-gate`'s `needs:` list in `.github/workflows/ci.yml`, and update `tests/support/ci-lifecycle.test.py` and `tests/support/ci-changes.test.mjs`.
6. **Before pushing:**
   - Run `npm run format:check`, `npm run lint`, `npm run check`, `npm run typecheck`, `npm run test:architecture`, `npm run test:ci-lifecycle`, and the relevant unit/PG/live target on Node.js 24.

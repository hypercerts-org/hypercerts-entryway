---
name: database-schema
description: Design, modify, migrate, and verify Entryway's dual-dialect (SQLite + PostgreSQL) Drizzle ORM 1.0.0-rc.4 schemas, native Drizzle Kit migrations, persistence ports, and transaction boundaries. Use whenever adding or altering tables, columns, indexes, Drizzle adapters, migration files, or startup database initialization.
---

# Entryway Database & Schema Workflow

Entryway targets **both SQLite and PostgreSQL** through Drizzle ORM and Drizzle Kit `1.0.0-rc.4`, with native Drizzle migrations applied on startup and canonical exported SQL snapshots checked in CI. Every schema change must preserve dual-dialect parity, forward-only upgrade safety for live deployments, and Entryway's database boundary.

## 1. Mandatory schema change workflow

Follow these steps in order whenever adding, altering, or dropping any table, column, index, or constraint:

1. **Edit both Drizzle schema modules together:**
   - `src/database/schema/sqlite.ts`
   - `src/database/schema/postgresql.ts`
   - Keep table names, column names, primary/foreign keys, uniqueness constraints, and indexes semantically identical across dialects. Name tables and columns for their purpose without project-name prefixes; preserve upstream protocol and Better Auth contract names.
   - If the table will be accessed through `DatabaseExecutor` CRUD helpers (`read`, `countBy`, `insert`, `update`, `remove`), register it in `src/database/executor.ts` (`sqliteTables` and `postgresTables`).

2. **Generate native Drizzle Kit migrations for both dialects:**
   - With a descriptive slug (recommended):
     ```sh
     npx drizzle-kit generate --config=drizzle.sqlite.config.ts --name=<descriptive_slug>
     npx drizzle-kit generate --config=drizzle.postgresql.config.ts --name=<descriptive_slug>
     ```
   - Or run `npm run db:generate` to generate both dialects with Drizzle's default slugs.
   - Inspect both generated folders under `src/database/migrations/sqlite/` and `src/database/migrations/postgresql/` (`migration.sql` + `snapshot.json`). Confirm the two dialects stay aligned in migration count and DDL intent, and verify the SQL is safe against populated databases.

3. **Refresh the canonical exported SQL snapshots:**
   ```sh
   npm run schema:export
   ```
   This updates `src/database/schema/sqlite.sql` and `src/database/schema/postgresql.sql`, which define the expected runtime `schema_identity` hash and let CI verify zero drift.

4. **Build and verify both dialects:**
   ```sh
   npm run build
   npm run schema:check
   node --test tests/contracts/schema-migrations.test.mjs
   DATABASE_DOMAIN=protocol npm run test:pg
   ```
   `tests/contracts/schema-migrations.test.mjs` asserts that SQLite and PostgreSQL migration folders align, that upgrading from the baseline preserves live data under concurrent startup, and that Drizzle's migrated tables and indexes match the raw `src/database/schema/<backend>.sql` export verbatim.

## 2. Hard invariants (never violate)

### Migration immutability and Drizzle ownership
- **Never edit, delete, reorder, or Prettier-format committed migrations.** Drizzle Kit's `migration.sql` hashes and `snapshot.json` history are immutable once merged; `src/database/migrations/` is ignored in `.prettierignore` for this reason.
- **Never hand-roll a migration runner or bypass Drizzle `migrate()`.** `src/database/connection.ts` uses `drizzle-orm/better-sqlite3/migrator` and `drizzle-orm/node-postgres/migrator` with `readMigrationFiles`, recording applied entries in `__drizzle_migrations` inside the active schema (`current_schema()` on PostgreSQL, never the default `"drizzle"` schema so parallel PostgreSQL test schemas never collide).
- **Never invoke Drizzle `migrate()` inside an already-open `BEGIN`.** Both `sqliteMigrate` and `postgresMigrate` manage their own transactions; startup serialization uses `runConnection` / `sqliteStartup` on SQLite and a schema-scoped session `pg_advisory_lock` on PostgreSQL.
- **Keep `SchemaConflict` fail-closed.** Unknown, tampered, diverged, or future databases (`version !== 1`, mismatched applied hashes/names, or `applied.length >= localMigrations.length` when `schema_identity` differs) must fail closed on startup. Do not weaken prefix or identity checks. Besides the recognized pre-migrator seeds, the single exception is a recorded cutover: `schema_identity_cutover` naming the stored and the current identity, with an exact ledger (and, on SQLite, a clean foreign-key check), lets startup finish an interrupted upgrade. `schema_identity_cutover` is a bookkeeping table created at startup beside `schema_identity`, outside Drizzle migrations; it is not Better Auth or application schema. Do not add other exceptions.
- **Never let Better Auth run runtime DDL.** All Better Auth schema tables live in `src/database/schema/{sqlite,postgresql}.ts` and evolve exclusively through Drizzle migrations.

### Live upgrade safety
- **Write additive, non-destructive DDL.** Production single-node and multi-node deployments apply pending migrations automatically on boot under concurrency. Adding a `NOT NULL` column to an existing table requires a safe `DEFAULT` (or a multi-step nullable → backfill → constrain migration). Never silently drop or truncate populated tables/columns without explicit operator coordination and a Changeset.
- **Keep build copies in sync.** `scripts/copy-database-schema.mjs` copies both `src/database/schema/*.sql` and `src/database/migrations/` into `dist/src/database/`; always run `npm run build` before running tests that load `dist/`.

### Persistence boundaries and transactions
- **Keep SQL, Drizzle schemas, and drivers inside `src/database/`.** Features consume focused `*.port.ts` interfaces wired from `src/compose-*.mjs` — never import Drizzle tables, `sql`, `better-sqlite3`, or `pg` from features or pure rules (enforced by `npm run check:architecture`).
- **Keep authority changes atomic.** Account identity (DID), email claims, custody updates, and Better Auth writes must commit together inside `transact()`, never as sequential provider calls.
- **Respect dialect locking rules.** Never pass an async callback to `better-sqlite3`'s synchronous `.transaction()`. On PostgreSQL, always scope advisory locks with `current_schema()` (`hashtext(coalesce(current_schema(), ''))`), never cluster-wide fixed keys.

## 3. Verification and release checklist

Before opening a PR that touches `src/database/`, `drizzle.*.config.ts`, or `scripts/copy-database-schema.mjs`:

1. **Static & build checks (Node.js 26):**
   - `npm run build`
   - `npm run schema:check`
   - `npm run format:check && npm run lint && npm run typecheck && npm run check`
   - `npm run check:architecture && npm run test:architecture`
2. **Dual-dialect test coverage:**
   - SQLite: `npm run test:unit` (or targeted `node --test` during iteration, plus full unit gate before handoff).
   - PostgreSQL 16: `DATABASE_DOMAIN=protocol npm run test:pg` plus every domain in `tests/support/database-domains.mjs` affected by your schema or adapter changes.
   - Register every new dual-dialect contract test in **exactly one** domain in `tests/support/database-domains.mjs` (and update `tests/support/database-domains.test.mjs`), following `.agents/skills/writing-tests/SKILL.md`.
3. **Documentation & Changesets:**
   - Update `docs/database.md` if operational contracts, configuration, or recovery semantics changed.
   - Add a named Changeset following `.agents/skills/writing-changesets/SKILL.md` whenever the change is operator-visible (new tables supporting an operator-facing feature, deployment configuration, or migration/recovery behavior).

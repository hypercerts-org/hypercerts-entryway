# Database configuration and contracts

Entryway uses Drizzle ORM and Drizzle Kit `1.0.0-rc.4`, `pg` `8.16.3`, and Better Auth `1.7.3`. Existing account password and app-password APIs remain active.

For PDS registry admin procedures — staging, verifier policies, empty-stock association, activation, health monitoring, host updates, draining, retirement, and keyring rotation — see [PDS registry operations](pds-registry.md).

## Configuration

The following table lists the environment variables that select Entryway's database backend and deployment topology:

| Setting | Values | Behavior |
| --- | --- | --- |
| `DATABASE_BACKEND` | `sqlite` (default) or `postgresql` | Selects the persistence driver and dialect |
| `DEPLOYMENT_MODE` | `single-node` (default) or `multi-node` | Controls whether shared PostgreSQL is required |
| `DATABASE_URL` | PostgreSQL connection URL | Required for `postgresql`; forbidden for `sqlite` |
| `STATE_DIRECTORY` | Directory path (default `/data`) | Stores the SQLite authority database file |

Single-node deployments accept either SQLite or PostgreSQL. Multi-node deployments require PostgreSQL; combining `sqlite` with `multi-node` fails before startup with `InvalidDatabaseConfiguration`. Configuration errors never print the supplied `DATABASE_URL`.

Related operational contracts live in dedicated guides:

- **Shared operations.** Durable admissions, attempt fences, integrated account and PDS workflows, operator-verified recovery, mail attempts, and authentication ordering are documented in [Shared operations](shared-operations.md).
- **Deployment lifecycle and failover.** Bounded database probing, request and worker draining, and single-node and two-node replica verification are documented in [Deployment lifecycle](deployment-profiles.md). Multi-node configuration validation is separate from replica failover and operation-lease verification.
- **Host placement.** New accounts land on enabled, healthy, trusted hosts ordered by configured `order` and then `hostId`. See [Activate a fresh registry authority](pds-registry.md#activate-a-fresh-registry-authority).

## Schema and transactions

Entryway manages schema evolution with native Drizzle Kit `1.0.0-rc.4` migrations under `src/database/migrations/{sqlite,postgresql}/` and Drizzle ORM's `migrate()` runner, alongside exported schema snapshots under `src/database/schema/` for verification and `schema_identity` checks. Public account migration and conversion of an existing ePDS deployment remain separate capabilities.

### Schema initialization, Drizzle migrations, and exports

- **Startup verification & Drizzle migrations.** Startup serializes initialization (via `runConnection` on SQLite and a schema-scoped `pg_advisory_lock` on PostgreSQL) and runs Drizzle's native `migrate()` (`drizzle-orm/better-sqlite3/migrator` / `drizzle-orm/node-postgres/migrator`) into `__drizzle_migrations` in the active schema. Fresh databases run the full migration history and record `schema_identity`. Existing pre-migrator databases whose `schema_identity` matches the exact `baseline` migration hash are automatically bridged into `__drizzle_migrations` and upgraded forward. Any unknown, diverged, tampered, or future schema identity fails closed with `SchemaConflict`. Better Auth never runs independent schema mutations.
- **Adding a future schema change.**
  1. Edit `src/database/schema/sqlite.ts` and `src/database/schema/postgresql.ts`.
  2. Run `npm run db:generate` (or `npx drizzle-kit generate --config=drizzle.<dialect>.config.ts --name=<slug>` for both dialects) so Drizzle Kit diffs the checked-in `snapshot.json` history and writes the new migrations under `src/database/migrations/{sqlite,postgresql}/`.
  3. Run `npm run schema:export` to update `src/database/schema/{sqlite,postgresql}.sql`.
  4. Verify with `npm run schema:check` and `tests/contracts/schema-migrations.test.mjs` on both SQLite and PostgreSQL (which asserts zero drift between Drizzle's migrated tables/indexes and the exported schema).
- **Reproducible exports.** Run `npm run schema:export` to regenerate the two checked-in SQL assets, or `npm run schema:check` to verify fresh exports without modifying files. Each invocation writes to a fresh ignored scratch directory.
- **Build artifacts.** `npm run build` copies `src/database/schema/*.sql` and `src/database/migrations/` into `dist/src/database/`. Runtime receipts hash the source and copied SQL, package pins, schema configurations, and export and copy scripts.

### Async boundaries and dialect locking

All database readers and mutations return Promises. Features interact only through focused account, authentication-state, OAuth, and mail contracts. Schema-backed Drizzle CRUD and native drivers stay inside `src/database/`; explicit SQL is restricted to schema initialization, transaction control and locking, and dialect-specific expressions.

Better Auth's public Drizzle adapter runs inside the same physical transaction context as account identity, email claims, browser sessions, and revocation mutations:

- **SQLite.** Uses one application connection guarded by a gate covering every reader, mutation, and provider adapter call. An async authority transaction holds that gate through commit or rollback, and nested operations reuse its connection with savepoints. Concurrent startup inside one process is gated before opening the file. Entryway never passes an async callback to `better-sqlite3`'s synchronous transaction API.
- **PostgreSQL.** Pins one client per transaction and acquires an advisory transaction lock for multi-statement authority mutations. Shared authority transactions — including Better Auth adapter calls inside them — explicitly set `READ COMMITTED`, overriding any non-default session isolation level. A waiting transaction therefore reads the preceding holder's commit in subsequent statements instead of retaining a stale `REPEATABLE READ` snapshot. Authority writes serialize while independent connections continue reading committed state.
- **Graceful close.** Closing the database rejects new work and drains admitted transactions before closing the driver or connection pool.

### Token rotation and challenge invariants

- **OAuth token rotation.** Rotation retains revocation-only links from historical token IDs to their successors, so delayed revocation invalidates the current token family while historical IDs remain unusable for access-token reads.
- **Challenge issuance.** Security challenge issuance revalidates the captured account and email inside the transaction that records its security version; SMTP delivery remains outside that transaction.

## Verification

After running `./tests/local.sh prepare` and `./tests/local.sh up`, run the database contract suite and PostgreSQL profile check:

```sh
./tests/local.sh database-contracts
```

`database-contracts` runs the same schema, authority, provider, and mail contracts against fresh SQLite and PostgreSQL fixtures, then creates a separate fresh Atmosphere in a Box project for the single-node PostgreSQL application profile:

- **Contract receipts.** Receipts record the backend, exact command, exit code, test files, and source manifest; JUnit records individual case results. PostgreSQL concurrency tests use distinct backend PIDs and observe an advisory lock wait before releasing the first transaction. SQLite isolation and draining-close contracts run real Better Auth adapter calls.
- **PostgreSQL application profile.** Runs HTTPS email OTP login through `main.mjs` and Mailpit, restarts the single Entryway instance, runs `pg_dump` and `pg_restore` inside the owned PostgreSQL container into a different database, verifies the same browser session and DID binding after restore, and confirms no SQLite fallback file exists. Its initial hosted account is a fixture; it does not cover signup, independent migration, replica failover, or production qualification. Cookies, credentials, and dumps stay in private volumes. Failed state is retained with its recorded identity; successful cleanup removes only that profile's project.
- **Standalone profile run.** Run `./tests/local.sh database-profile` to execute only the PostgreSQL profile in a fresh `tests/.runtime/postgresql-profile-<run>` checkout and distinct Compose project. Never reuse another worker's runtime.

Full baseline verification runs `./tests/local.sh fresh`, `./tests/local.sh database-contracts`, and `./tests/local.sh resilience-profiles`. For full command reference and domain filtering (`DATABASE_DOMAIN`), see [Testing](testing.md). For remaining open areas such as moderation coordination, see [Implementation assessment](implementation-assessment.md).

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
| `DATABASE_POOL_MAX` | Integer `2`–`100` (default `10`) | Pooled PostgreSQL connections per Entryway process; forbidden for `sqlite` |
| `DATABASE_LOCK_WAIT_MS` | Integer `100`–`120000` (default `15000`) | Longest wait for the authority lock, in the node's queue and at PostgreSQL together; forbidden for `sqlite`. See [Authority-lock limits](#authority-lock-limits) |
| `DATABASE_STATEMENT_TIMEOUT_MS` | Integer `1000`–`600000` (default `30000`) | Longest single statement, row-lock waits included, inside an authority transaction or read snapshot; forbidden for `sqlite` |
| `DATABASE_TRANSACTION_IDLE_MS` | Integer `1000`–`600000` (default `30000`) | PostgreSQL ends an authority transaction or read snapshot idle this long between statements; forbidden for `sqlite` |

Single-node deployments accept either SQLite or PostgreSQL. Multi-node deployments require PostgreSQL; combining `sqlite` with `multi-node` fails before startup with `InvalidDatabaseConfiguration`. Configuration errors never print the supplied `DATABASE_URL`.

Related operational contracts live in dedicated guides:

- **Shared operations.** Durable admissions, attempt fences, integrated account and PDS workflows, operator-verified recovery, mail attempts, and authentication ordering are documented in [Shared operations](shared-operations.md).
- **Deployment lifecycle and failover.** Bounded database probing, request and worker draining, and single-node and two-node replica verification are documented in [Deployment lifecycle](deployment-profiles.md). `DEPLOYMENT_MODE=multi-node` validates configuration only; it does not detect other nodes or verify failover. For several nodes behind the shipped ingress, see [Run multiple nodes](deployment.md#run-multiple-nodes); for what they cost on one database, see [Several nodes on one database](#several-nodes-on-one-database).
- **Host placement.** New accounts land on enabled, healthy, trusted hosts ordered by configured `order` and then `hostId`. See [Activate a fresh registry authority](pds-registry.md#activate-a-fresh-registry-authority).

### Connection budget

Each Entryway process holds up to `DATABASE_POOL_MAX` pooled connections and can open up to two more outside the pool: every readiness probe uses its own short-lived connection, at most one at a time per probe kind, and a process has at most two probe kinds. Size the PostgreSQL server so that:

```text
max_connections ≥ peak nodes × (DATABASE_POOL_MAX + 2) + superuser-reserved + operator sessions
```

- **Peak nodes** counts every Entryway process connected at once, including old and new processes that overlap during a deploy.
- **Probes.** The ingress checks each node's `/_readyz` every two seconds by default, and each check may open one of the two extra connections.
- **Superuser-reserved** is the server's `superuser_reserved_connections`; **operator sessions** are the `psql`, backup and monitoring connections you expect at the same time.

Check your provider's documented limit before raising `DATABASE_POOL_MAX` or adding nodes. Entryway does not check `max_connections` at startup.

## Schema and transactions

Entryway manages schema changes with native Drizzle Kit `1.0.0-rc.4` migrations under `src/database/migrations/` and runs them on startup with Drizzle ORM `migrate()`. Exported SQL snapshots under `src/database/schema/` verify schema parity and compute `schema_identity`. Public account migration and whole-PDS onboarding remain separate workflows.

### Migrations and startup verification

Entryway keeps SQLite and PostgreSQL schemas in sync and upgrades existing databases automatically on boot:

- **Serialized startup migrations.** Entryway acquires a startup lock (a serialized connection gate on SQLite, or a schema-scoped `pg_advisory_lock` on PostgreSQL) and runs Drizzle `migrate()` into `__drizzle_migrations` in the active schema.
- **Fresh and existing databases.** Fresh databases run the full migration history and write `schema_identity`. Existing pre-migration databases from PR #88 through PR #101 (matching the `baseline` migration hash) and from TECH-690 B1 bridge into `__drizzle_migrations` and upgrade forward automatically without data loss, and databases already initialized on PR #102 normalize to the canonical migration ledger without replaying DDL.
- **Fail-closed safety.** Unknown, tampered, diverged, or newer schemas stop startup with `SchemaConflict` without modifying application data (startup does create the `schema_identity_cutover` bookkeeping table first). Besides the recognized pre-migrator seeds, the one exception is a cutover this release recorded itself: before migrating, startup records the identity it upgrades from in `schema_identity_cutover`, and if it stops after the migrations committed but before advancing `schema_identity`, restarting the same release finishes the cutover. Only an exact ledger, a passing foreign-key check on SQLite and a record naming both the stored and this release's identity qualify; a complete ledger under any other identity still fails closed. The record and the exact ledger are the only evidence checked, so hand-forged ledger rows are outside what this guard can detect. A database left by an earlier build that did not record the cutover is not recoverable this way; restore the backup. `schema_identity_cutover` is bookkeeping outside the exported schema, beside `schema_identity`. Better Auth never mutates schema on its own.
- **Several nodes.** A release that changes the schema cannot be rolled node by node: when the first new node advances `schema_identity`, running nodes of the older release stop being ready. See [Upgrade several nodes](deployment.md#upgrade-several-nodes).
- **Operator groups.** `operator_groups`, `operator_group_members` and `operator_group_pds_grants` hold the groups that administrators define at `/admin/operators`. Group names are unique without regard to the case of the letters A to Z; PostgreSQL also ignores the case of other letters where the database locale defines it. Deleting a group deletes its member and grant rows, and a grant must name a registered host. The release that adds these tables needs a coordinated cutover: a node of the previous release refuses the migrated database.
- **Delegated admin keys.** `delegated_admin_keys` holds the [keys](pds-registry.md#delegated-admin-keys) for single PDSes: the digest of each secret and never the secret, or the `did:key` that the key was made for, the capabilities, the expiry, and who created and revoked the key. A revoked or expired key keeps its row, also when its operator group is deleted, so `group_id` can name a group that is gone. The release that adds this table needs a coordinated cutover as well.
- **Build output.** `npm run build` copies `src/database/schema/*.sql` and `src/database/migrations/` into `dist/src/database/`.

### Add a schema change

Follow these steps whenever you add or change tables, columns, or indexes:

1. Edit both `src/database/schema/sqlite.ts` and `src/database/schema/postgresql.ts`.
2. Generate matching Drizzle Kit migrations for both dialects:

   ```sh
   npx drizzle-kit generate --config=drizzle.sqlite.config.ts --name=<slug>
   npx drizzle-kit generate --config=drizzle.postgresql.config.ts --name=<slug>
   ```

   You can also run `npm run db:generate` to generate both with default names.
3. Run `npm run schema:export` to update `src/database/schema/sqlite.sql` and `src/database/schema/postgresql.sql`.
4. Verify zero drift and upgrade safety on both dialects:

   ```sh
   npm run build
   npm run schema:check
   node --test tests/contracts/schema-migrations.test.mjs
   DATABASE_DOMAIN=protocol npm run test:pg
   ```

### Async boundaries and dialect locking

All database readers and mutations return Promises. Features interact only through focused account, authentication-state, OAuth, and mail contracts. Schema-backed Drizzle CRUD and native drivers stay inside `src/database/`; explicit SQL is restricted to schema initialization, transaction control and locking, and dialect-specific expressions.

Better Auth's public Drizzle adapter runs inside the same physical transaction context as account identity, email claims, browser sessions, and revocation mutations:

- **SQLite.** Uses one application connection guarded by a gate covering every reader, mutation, and provider adapter call. Opening an existing SQLite file runs `PRAGMA quick_check(1)` (failing closed with `DatabaseIntegrityConflict` on page corruption) and `PRAGMA foreign_key_check` (failing closed with `SchemaConflict` on broken references) before serving traffic. An async authority transaction holds that gate through commit or rollback, and nested operations reuse its connection with savepoints. Concurrent startup inside one process is gated before opening the file. Entryway never passes an async callback to `better-sqlite3`'s synchronous transaction API.
- **PostgreSQL.** Pins one client per transaction and acquires an advisory transaction lock for multi-statement authority mutations. Shared authority transactions — including Better Auth adapter calls inside them — explicitly set `READ COMMITTED`, overriding any non-default session isolation level. A waiting transaction therefore reads the preceding holder's commit in subsequent statements instead of retaining a stale `REPEATABLE READ` snapshot. Authority writes serialize while independent connections continue reading committed state.
- **Read snapshots.** Status reads that must be consistent across several queries, such as a host drain's run, counts and errors, use a read-only snapshot instead of an authority transaction: `REPEATABLE READ READ ONLY` on PostgreSQL and a deferred transaction on SQLite. A snapshot takes no authority lock. On PostgreSQL it neither waits for writers nor makes them wait; on SQLite it takes no write lock, but shares the process's one connection, so writes in the same process wait for it to finish. Writes and authority transactions inside a snapshot fail with `ReadOnlyTransaction`, also when the snapshot runs inside a transaction.
- **Graceful close.** Closing the database rejects new work and drains admitted transactions before closing the driver or connection pool.

### Authority-lock limits

On PostgreSQL, a node's authority transactions first wait their turn in memory, without a pooled connection. Only one connection per node waits on the advisory lock, so reads on that node keep a free connection however many authority transactions are queued. Three limits stop one stalled or slow transaction from holding up every node:

- **Lock wait.** A transaction that has not acquired the lock within `DATABASE_LOCK_WAIT_MS` fails with `AuthorityBusy` (HTTP 503 with `Retry-After: 1`). The limit covers the wait in the node's queue and at PostgreSQL together; it can be exceeded by one database round trip. Background workers retry on their next pass, and a running operation's lease renewal retries at its next heartbeat while the lease is still valid. Closing a node still runs the transactions already queued on it.
- **Idle holder.** PostgreSQL ends a transaction that holds the lock but sends no statement for `DATABASE_TRANSACTION_IDLE_MS`, for example because its process froze or its node died, and the lock passes to the next waiter. The caller of the ended transaction fails with `DatabaseTransactionAborted`, and its connection is discarded.
- **Statement.** Once the lock is held, each statement, including a wait for a row lock, is limited to `DATABASE_STATEMENT_TIMEOUT_MS` and fails with `DatabaseStatementTimeout`. This limit does not apply to the wait for the authority lock itself, so it may be shorter than `DATABASE_LOCK_WAIT_MS`.

Entryway sets these limits inside each transaction, so startup migrations and plain reads keep the server's defaults. An authority transaction never waits on HTTP or SMTP, so the idle and statement limits only cut off transactions that are stuck; measure your slowest transactions before lowering them. SQLite runs one node in one process and has none of these limits.

### Several nodes on one database

Every PostgreSQL authority transaction takes the same advisory lock for its schema, on every node. Several nodes therefore add availability, not write throughput:

- **Writes are serialized across the deployment.** Authority writes from all nodes queue on one lock. Each node sends one of its waiting transactions to the lock at a time and keeps the rest queued in memory, so reads on a node do not wait for free connections while its writes wait for the lock. A wait longer than `DATABASE_LOCK_WAIT_MS` fails with `AuthorityBusy`; see [Authority-lock limits](#authority-lock-limits).
- **Every node runs every background worker.** Health sweep, health notices and health sampling run every `PDS_HEALTH_INTERVAL_MS`; reconciliation, host drain, PLC key rotation and mail run every 30 seconds. Removal of expired OAuth requests, replay records and sign-in flows runs every 60 seconds and needs no claim: each batch is one authority transaction, so the second node finds nothing left. Nodes coordinate through claims in the database, so a host is probed, a mail row delivered and a drain move admitted once, not once per node; a PostgreSQL contract runs each of the health, reconciliation, drain and mail workers in three processes on one schema to check this. PLC key rotation coordinates through the per-account admission, and its contract runs two workers in one process.
- **Idle work still takes the lock.** Each worker pass opens short authority transactions even when it finds nothing to do, and health sampling does so for every registered host. Lock traffic at idle therefore grows with the number of nodes and, for sampling, with the number of hosts, and other writes wait behind it.
- **A starting node holds the lock while it checks migrations**, also on an already-migrated schema, so writes on the other nodes wait until its check ends.

The settings that change this cost are `PDS_HEALTH_INTERVAL_MS` (how often the health workers run), `DATABASE_LOCK_WAIT_MS` (how long a write waits for the lock before it fails) and `OPERATION_LEASE_MS` (how soon another node takes over a crashed owner's operation). Background workers cannot be turned off on some nodes. The measurement command in [Testing](testing.md#measure-several-nodes-on-one-database) reports lock transactions per worker round, lock waits, write latency with and without worker load, connections per node and startup time for one to three nodes; its numbers hold only for the machine and database settings it reports with them.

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

Full baseline verification runs `./tests/local.sh fresh`, `./tests/local.sh database-contracts`, and `./tests/local.sh resilience-profiles`. For full command reference and domain filtering (`DATABASE_DOMAIN`), see [Testing](testing.md). For remaining open areas, see [Implementation assessment](implementation-assessment.md).

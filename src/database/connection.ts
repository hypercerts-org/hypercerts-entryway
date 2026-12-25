import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { Socket } from "node:net";
import Database from "better-sqlite3";
import pg from "pg";
import {
  drizzle as sqliteDrizzle,
  type BetterSQLite3Database,
} from "drizzle-orm/better-sqlite3";
import { migrate as sqliteMigrate } from "drizzle-orm/better-sqlite3/migrator";
import {
  drizzle as postgresDrizzle,
  type NodePgDatabase,
} from "drizzle-orm/node-postgres";
import { migrate as postgresMigrate } from "drizzle-orm/node-postgres/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { sql, type Column, type SQL } from "drizzle-orm";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { BetterAuthOptions } from "better-auth";
import * as sqliteSchema from "./schema/sqlite.js";
import * as postgresSchema from "./schema/postgresql.js";
import type {
  Execute,
  DatabaseExecutor,
  TableName,
  StoredRow,
  NewRow,
  SelectOptions,
} from "./executor.js";
import { and, count, eq, asc, desc, lt, ne, inArray } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { PgTable } from "drizzle-orm/pg-core";
import { serialize, deserialize } from "./serialization.js";
import type { OperationClaim } from "./operation-ownership.port.js";
import { DomainError } from "../accounts/errors.js";
import { classifyExternalAttempt } from "../accounts/operation-ownership.js";
import { createDeviceAccountMemberships } from "./drizzle/oauth-device-accounts.js";

function extractRotationKeys(value: unknown): string[] | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.type === "plc_tombstone") return [];
  if (!Array.isArray(record.rotationKeys)) return null;
  const keys = record.rotationKeys.filter(
    (item): item is string => typeof item === "string",
  );
  return keys.length > 0 ? keys : null;
}

function readObservationTimestamp(
  parsed: Record<string, unknown>,
  snapshot: Record<string, unknown> | null,
): string | null {
  const candidates = [
    snapshot?.at,
    parsed.at,
    snapshot?.observedAt,
    parsed.observedAt,
    parsed.createdAt,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
}

function readObservationRotationKeys(
  parsed: Record<string, unknown>,
  snapshot: Record<string, unknown> | null,
): string[] | null {
  if (snapshot?.tombstone === true) return [];
  const entries = Array.isArray(parsed.entries)
    ? (parsed.entries as Record<string, unknown>[])
    : null;
  if (snapshot && typeof snapshot.headCid === "string" && entries !== null) {
    const head = entries.find((entry) => entry?.cid === snapshot.headCid);
    const headKeys = extractRotationKeys(head?.operation);
    if (headKeys !== null) return headKeys;
  }
  return extractRotationKeys(parsed) ?? extractRotationKeys(parsed.operation);
}

function resolveObservedRotationKeys(
  observations: readonly { value: string }[],
): { keys: string[] | null; observedAt: string | null } {
  let latestKeys: string[] | null = null;
  let observedAt: string | null = null;
  for (const obs of observations) {
    let parsed: Record<string, unknown>;
    try {
      const decoded = JSON.parse(obs.value) as unknown;
      if (!decoded || typeof decoded !== "object") continue;
      parsed = decoded as Record<string, unknown>;
    } catch {
      continue;
    }
    const snapshot =
      parsed.snapshot && typeof parsed.snapshot === "object"
        ? (parsed.snapshot as Record<string, unknown>)
        : null;
    const keys = readObservationRotationKeys(parsed, snapshot);
    if (keys === null) continue;
    const at = readObservationTimestamp(parsed, snapshot);
    const isNewer =
      latestKeys === null ||
      (at !== null &&
        (observedAt === null ||
          at > observedAt ||
          (at === observedAt && (keys.length === 0 || latestKeys.length > 0))));
    if (isNewer) {
      latestKeys = keys;
      observedAt = at;
    }
  }
  return { keys: latestKeys, observedAt };
}

function resolveCustodyOpRotationKeys(
  custodyOps: readonly { cid: string; operation: string }[],
  custodyHistory: readonly { cid: string }[],
): string[] | null {
  const parsedOps = new Map<string, { keys: string[]; prev: string | null }>();
  for (const op of custodyOps) {
    try {
      const parsed = JSON.parse(op.operation) as Record<string, unknown>;
      const keys = extractRotationKeys(parsed);
      if (keys) {
        parsedOps.set(op.cid, {
          keys,
          prev: typeof parsed.prev === "string" ? parsed.prev : null,
        });
      }
    } catch {
      // Ignore malformed custody operation projections.
    }
  }
  for (const event of custodyHistory) {
    const match = parsedOps.get(event.cid);
    if (match) return match.keys;
  }
  if (parsedOps.size === 0) return null;
  const referencedAsPrev = new Set<string>();
  for (const op of parsedOps.values()) {
    if (op.prev) referencedAsPrev.add(op.prev);
  }
  for (const [cid, op] of parsedOps) {
    if (!referencedAsPrev.has(cid)) return op.keys;
  }
  return parsedOps.values().next().value?.keys ?? null;
}

function independentRecoveryReason(hasUserRecoveryKey: boolean | null): string {
  if (hasUserRecoveryKey === true) return "independent-user-key-present";
  if (hasUserRecoveryKey === false)
    return "missing-independent-recovery-authority";
  return "custody-unobserved";
}

type Orm = BetterSQLite3Database | NodePgDatabase;
type Context = {
  execute: Execute;
  transaction: boolean;
  /** The session can no longer be trusted (its ROLLBACK failed); the client
   * is discarded on release instead of returning to the pool. */
  discard: boolean;
  /** True once the driver has reported this session lost. */
  lost: () => boolean;
  active: boolean;
  savepoint: number;
} & (
  | { backend: "sqlite"; orm: BetterSQLite3Database }
  | { backend: "postgresql"; orm: NodePgDatabase }
);
export type DatabaseConfiguration =
  | { backend: "sqlite"; path: string }
  | {
      backend: "postgresql";
      url: string;
      poolMax?: number;
      /** Total wait for the authority lock: the node's queue plus the
       * PostgreSQL advisory lock. */
      lockWaitMs?: number;
      /** Bound on one statement inside an authority transaction or snapshot,
       * row-lock waits included; not applied to the authority-lock wait. */
      statementTimeoutMs?: number;
      /** The server ends a transaction or snapshot idle this long between
       * statements, releasing the authority lock it holds. */
      transactionIdleMs?: number;
    };

/** Owns every physical connection. Async SQLite transactions hold the connection
 * gate until commit/rollback; provider operations and reads use that same gate.
 * Reentrant helpers inherit only the active transaction executor, never a pool.
 * The better-sqlite3 transaction(callback) API is never given an async callback. */
const sqliteStartup = new Map<string, Promise<void>>();
/** True when an error in the `cause` chain (Drizzle wraps pg errors) shows the
 * backend session has ended. Classify by the non-localized SQLSTATE first:
 * class 08 (connection exception), 57P01/57P02/57P03 (admin/crash shutdown,
 * cannot connect now) or 25P03 (idle-in-transaction timeout). `severity` is
 * localized by lc_messages, so FATAL/PANIC
 * is only a fallback for servers using English messages. */
const isFatalPostgresError = (error: unknown): boolean => {
  const seen = new Set<Error>();
  for (let current = error; current instanceof Error; current = current.cause) {
    if (seen.has(current)) break;
    seen.add(current);
    const { code, severity } = current as {
      code?: unknown;
      severity?: unknown;
    };
    if (
      typeof code === "string" &&
      (code.startsWith("08") ||
        ["57P01", "57P02", "57P03", "25P03"].includes(code))
    )
      return true;
    if (severity === "FATAL" || severity === "PANIC") return true;
  }
  return false;
};
/** The SQLSTATE of the first error in the `cause` chain that carries one. */
const sqlState = (error: unknown): string | undefined => {
  const seen = new Set<Error>();
  for (let current = error; current instanceof Error; current = current.cause) {
    if (seen.has(current)) break;
    seen.add(current);
    const { code } = current as { code?: unknown };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
};
export async function openDatabase(configuration: DatabaseConfiguration) {
  if (configuration.backend !== "sqlite" || configuration.path === ":memory:")
    return connectDatabase(configuration);
  const key = resolve(configuration.path),
    previous = sqliteStartup.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((done) => {
    release = done;
  });
  sqliteStartup.set(key, current);
  await previous;
  try {
    return await connectDatabase(configuration);
  } finally {
    release();
    if (sqliteStartup.get(key) === current) sqliteStartup.delete(key);
  }
}
async function connectDatabase(configuration: DatabaseConfiguration) {
  const backend = configuration.backend;
  const context = new AsyncLocalStorage<Context>();
  const txScope = new AsyncLocalStorage<{ queue: Promise<void> }>();
  // Set for the work of a `snapshot` only, so a snapshot inside a transaction
  // refuses writes without affecting that transaction's other work.
  const readOnlyScope = new AsyncLocalStorage<true>();
  const operationFence = new AsyncLocalStorage<OperationClaim>();
  let queue = Promise.resolve();
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let closeDriver: () => Promise<void>;
  let probeDriver: (deadline: number, bootstrap: boolean) => Promise<boolean>;
  let probeFlight: Promise<boolean> | undefined;
  let bootstrapProbeFlight: Promise<boolean> | undefined;
  const probeSql = (bootstrap: boolean) =>
    bootstrap
      ? "SELECT version,identity FROM schema_identity WHERE (SELECT count(*) FROM authority_phase) = 1 AND EXISTS (SELECT 1 FROM authority_phase WHERE id = 1 AND phase = 'bootstrap' AND generation = 1)"
      : "SELECT version,identity FROM schema_identity";
  let runConnection: <T>(
    operation: (current: Context) => Promise<T>,
  ) => Promise<T>;
  const makeSqliteExecutor =
    (orm: BetterSQLite3Database): Execute =>
    async (query, mode) => {
      if (mode === "all") return { rows: await orm.all(query), changes: 0 };
      const result = await orm.run(query);
      return { rows: [], changes: result.changes };
    };
  if (configuration.backend === "sqlite") {
    const driver = new Database(configuration.path);
    driver.pragma("journal_mode = WAL");
    driver.pragma("foreign_keys = ON");
    driver.pragma("busy_timeout = 5000");
    const orm = sqliteDrizzle({ client: driver });
    runConnection = async (operation) => {
      const previous = queue;
      let release!: () => void;
      queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      const current: Context = {
        backend: "sqlite",
        execute: makeSqliteExecutor(orm),
        orm,
        transaction: false,
        discard: false,
        lost: () => false,
        active: true,
        savepoint: 0,
      };
      try {
        return await context.run(current, () => operation(current));
      } finally {
        current.active = false;
        release();
      }
    };
    probeDriver = (deadline, bootstrap) => {
      if (bootstrap && configuration.path !== ":memory:") {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining < 1 || closing) return Promise.resolve(false);
        let reader: Database.Database | undefined;
        try {
          reader = new Database(configuration.path, {
            readonly: true,
            fileMustExist: true,
            timeout: remaining,
          });
          const rows = reader.prepare(probeSql(true)).all() as {
            version: number;
            identity: string;
          }[];
          return Promise.resolve(
            performance.now() < deadline &&
              rows.length === 1 &&
              rows[0]?.version === 1 &&
              rows[0].identity === identity,
          );
        } finally {
          reader?.close();
        }
      }
      return runConnection(async (current) => {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining < 1 || closing) return false;
        driver.pragma(`busy_timeout = ${remaining}`);
        try {
          const result = await current.execute(
            sql.raw(probeSql(bootstrap)),
            "all",
          );
          const rows = result.rows as { version: number; identity: string }[];
          return (
            performance.now() < deadline &&
            rows.length === 1 &&
            rows[0]?.version === 1 &&
            rows[0].identity === identity
          );
        } finally {
          driver.pragma("busy_timeout = 5000");
        }
      });
    };
    closeDriver = async () => {
      await queue;
      driver.close();
    };
  } else {
    // int8 stores bounded millisecond clocks and counters; do not mutate pg's
    // process-global parsers (other libraries may need bigint strings).
    const pool = new pg.Pool({
      connectionString: configuration.url,
      max: configuration.poolMax ?? 10,
      // Lets this process notice a server or network path that went away
      // without closing the socket. A dead holder's lock is released by the
      // server-side transaction timeouts, not by this.
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      types: {
        getTypeParser: (oid: number, format?: "text" | "binary") =>
          oid === 20
            ? (value: string) => {
                const result = Number(value);
                if (!Number.isSafeInteger(result))
                  throw new Error("InvalidDatabaseInteger");
                return result;
              }
            : pg.types.getTypeParser(oid, format),
      },
    });
    // pg removes failed idle clients itself; handling this event prevents a DB
    // outage from becoming an unhandled process error. Probes decide readiness.
    pool.on("error", () => {});
    // Attach a client error listener when the client is created, before pg can
    // parse any server message. pg-pool removes its own idle listener while a
    // client is checked out, and a listener added after `await pool.connect()`
    // is too late: ReadyForQuery and a backend ErrorMessage can arrive in one
    // socket read and emit 'error' before the await resumes. Broken clients
    // are discarded on release instead of being handed out again.
    const brokenClients = new WeakSet<pg.ClientBase>();
    pool.on("connect", (client) => {
      client.on("error", () => brokenClients.add(client));
    });
    probeDriver = async (deadline, bootstrap) => {
      const remaining = () =>
        Math.max(1, Math.floor(deadline - performance.now()));
      // Own the underlying transport through pg's public stream configuration.
      // pg still performs its configured TLS negotiation over this socket.
      const transport = new Socket();
      const client = new pg.Client({
        connectionString: configuration.url,
        stream: () => transport,
        connectionTimeoutMillis: remaining(),
        query_timeout: remaining(),
        statement_timeout: remaining(),
      });
      client.on("error", () => {});
      const expiry = setTimeout(() => transport.destroy(), remaining());
      try {
        await client.connect();
        if (performance.now() >= deadline || closing) return false;
        // pg8 supports per-query timeouts; its QueryConfig declaration omits
        // that option, so retain the structural query value explicitly.
        const query = {
          text: probeSql(bootstrap),
          query_timeout: remaining(),
        };
        const result = await client.query(query);
        const rows = result.rows as { version: number; identity: string }[];
        return (
          performance.now() < deadline &&
          rows.length === 1 &&
          rows[0]?.version === 1 &&
          rows[0].identity === identity
        );
      } finally {
        try {
          // A successful query does not make graceful peer closure bounded.
          // This one-query client owns no transaction or reusable pool state.
          transport.destroy();
          await client.end();
        } finally {
          clearTimeout(expiry);
        }
      }
    };
    runConnection = async (operation) => {
      const client = await pool.connect();
      let fatal = false;
      const orm = postgresDrizzle({ client });
      const current: Context = {
        backend: "postgresql",
        orm,
        transaction: false,
        discard: false,
        lost: () => brokenClients.has(client),
        active: true,
        savepoint: 0,
        execute: async (query) => {
          const result = await orm.execute(query);
          // Drizzle supplies its own parser for raw execute results. Normalize
          // bounded int8 counters/clocks here as well as schema-decoded reads.
          const rows = (result.rows as Record<string, unknown>[]).map((row) =>
            Object.fromEntries(
              result.fields.map((field) => {
                const value = row[field.name];
                if (field.dataTypeID !== 20 || value === null)
                  return [field.name, value];
                const number = Number(value);
                if (!Number.isSafeInteger(number))
                  throw new Error("InvalidDatabaseInteger");
                return [field.name, number];
              }),
            ),
          );
          return { rows, changes: result.rowCount ?? 0 };
        },
      };
      try {
        return await context.run(current, () => operation(current));
      } catch (error) {
        // A FATAL reply ends the backend, but pg keeps the client queryable
        // until the socket closes. Do not return it to the idle pool.
        if (isFatalPostgresError(error)) fatal = true;
        throw error;
      } finally {
        current.active = false;
        client.release(brokenClients.has(client) || fatal || current.discard);
      }
    };
    closeDriver = () => pool.end();
  }
  const connected = async <T>(
    operation: (current: Context) => Promise<T>,
    // Work the authority gate admitted before close() runs to completion,
    // like work that had already taken a connection.
    admitted = false,
  ): Promise<T> => {
    const current = context.getStore();
    if (current) {
      if (!current.active) throw new Error("ExpiredDatabaseTransaction");
      return operation(current);
    }
    if (closing && !admitted) throw new Error("DatabaseClosed");
    return runConnection(operation);
  };
  const lockWaitMs =
    configuration.backend === "postgresql"
      ? (configuration.lockWaitMs ?? 15_000)
      : 0;
  const statementTimeoutMs =
    configuration.backend === "postgresql"
      ? (configuration.statementTimeoutMs ?? 30_000)
      : 0;
  const transactionIdleMs =
    configuration.backend === "postgresql"
      ? (configuration.transactionIdleMs ?? 30_000)
      : 0;
  const authorityBusy = () =>
    new DomainError(
      "AuthorityBusy",
      503,
      "The account authority is busy; retry shortly",
    );
  /** Why a top-level transaction or snapshot failed, in stable terms where
   * the database ended it. Anything else is reported unchanged. */
  const transactionFailure = (current: Context, error: unknown): unknown => {
    if (backend !== "postgresql" || error instanceof DomainError) return error;
    const state = sqlState(error);
    let failure: DomainError | undefined;
    if (state === "57014")
      failure = new DomainError(
        "DatabaseStatementTimeout",
        500,
        "A database statement was cancelled or exceeded its time limit",
      );
    else if (state === "25P03" || current.lost())
      failure = new DomainError(
        "DatabaseTransactionAborted",
        500,
        "The database ended the transaction",
      );
    if (!failure) return error;
    failure.cause = error;
    return failure;
  };
  // Top-level PostgreSQL authority transactions of this handle wait their turn
  // here, in memory and without a pool client, so at most one client of the
  // handle waits on the advisory lock. Transactions of one schema serialize at
  // the database anyway, so this costs no throughput. The queue belongs to the
  // handle: two handles in one process still contend only at the database.
  const gate = {
    held: false,
    waiters: [] as { grant: () => void }[],
    // Resolved once the gate has no holder and no waiter; close() waits for it.
    idle: [] as (() => void)[],
  };
  const queueAtGate = (deadline: number) =>
    new Promise<void>((resolve, reject) => {
      const waiter = {
        grant: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(
        () => {
          const index = gate.waiters.indexOf(waiter);
          if (index >= 0) gate.waiters.splice(index, 1);
          reject(authorityBusy());
        },
        Math.max(0, deadline - performance.now()),
      );
      gate.waiters.push(waiter);
    });
  const releaseGate = () => {
    const next = gate.waiters.shift();
    if (next) {
      next.grant();
      return;
    }
    gate.held = false;
    for (const resolve of gate.idle.splice(0)) resolve();
  };
  // `SET LOCAL` lasts for the whole transaction, so the limits change around
  // the lock: while waiting, only the remaining budget applies; once the lock
  // is held, the leftover budget must not cut short a later row-lock wait,
  // which the statement limit bounds instead.
  const acquireAuthorityLock = async (current: Context, deadline: number) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw authorityBusy();
    await current.execute(
      sql`SELECT set_config('lock_timeout', ${String(remaining)}, true), set_config('statement_timeout', '0', true), set_config('idle_in_transaction_session_timeout', ${String(transactionIdleMs)}, true)`,
      "all",
    );
    try {
      await current.execute(
        sql`SELECT pg_advisory_xact_lock(727014682, hashtext(coalesce(current_schema(), '')))`,
        "all",
      );
    } catch (error) {
      if (sqlState(error) === "55P03") throw authorityBusy();
      throw error;
    }
    await current.execute(
      sql`SELECT set_config('lock_timeout', '0', true), set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`,
      "all",
    );
  };
  const transact = <T>(operation: () => Promise<T>): Promise<T> => {
    if (readOnlyScope.getStore())
      return Promise.reject(new Error("ReadOnlyTransaction"));
    const outer = context.getStore();
    if (backend !== "postgresql" || outer?.transaction)
      return runTransaction(operation);
    if (closing && !outer) return Promise.reject(new Error("DatabaseClosed"));
    const deadline = performance.now() + lockWaitMs;
    const gated = () =>
      runTransaction(operation, deadline).finally(releaseGate);
    // A free gate is taken in this turn, so the transaction asks the pool for
    // its client in the same turn as before the gate existed.
    if (!gate.held) {
      gate.held = true;
      return gated();
    }
    return queueAtGate(deadline).then(gated);
  };
  /** `deadline` is set for a top-level PostgreSQL transaction the authority
   * gate admitted; such a transaction runs even if close() began meanwhile. */
  const runTransaction = <T>(
    operation: () => Promise<T>,
    deadline?: number,
  ): Promise<T> =>
    connected(async (current) => {
      const parentScope = txScope.getStore();
      const runSavepoint = async () => {
        const nested = current.transaction;
        const savepoint = `authority_${++current.savepoint}`;
        // The advisory-lock waiter must see the preceding commit even when the
        // connection's configured default isolation is REPEATABLE READ.
        let begin =
          backend === "sqlite"
            ? "BEGIN IMMEDIATE"
            : "BEGIN ISOLATION LEVEL READ COMMITTED";
        if (nested) begin = `SAVEPOINT ${savepoint}`;
        await current.execute(sql.raw(begin), "run");
        current.transaction = true;
        // Drain in-flight sibling transacts before COMMIT / RELEASE / ROLLBACK.
        // Every slot is released in `finally`, so awaiting the tail cannot deadlock.
        const scope = { queue: Promise.resolve() };
        try {
          // All multi-statement authority mutations serialize across independent PG
          // connections sharing a schema. Scoping by current_schema() keeps
          // production (public) strictly serialized while letting isolated test
          // schemas run concurrently without global lock contention. No
          // HTTP/SMTP is allowed inside this database transaction.
          if (!nested && backend === "postgresql")
            await acquireAuthorityLock(
              current,
              deadline ?? performance.now() + lockWaitMs,
            );
          await checkOperationFence();
          const result = await txScope.run(scope, operation);
          await checkOperationFence();
          await scope.queue;
          await current.execute(
            sql.raw(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT"),
            "run",
          );
          return result;
        } catch (error) {
          await scope.queue;
          if (nested) {
            await current.execute(
              sql.raw(`ROLLBACK TO SAVEPOINT ${savepoint}`),
              "run",
            );
            await current.execute(
              sql.raw(`RELEASE SAVEPOINT ${savepoint}`),
              "run",
            );
            throw error;
          }
          throw await rollBack(current, transactionFailure(current, error));
        } finally {
          current.transaction = nested;
        }
      };
      if (!parentScope) return runSavepoint();
      const previous = parentScope.queue;
      let release!: () => void;
      parentScope.queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await runSavepoint();
      } finally {
        release();
      }
    }, deadline !== undefined);
  /** Rolls back a failed top-level transaction and returns why it failed. A
   * session the server already ended cannot roll back, and its transaction is
   * gone with it: report the failure, not the rollback, and never reuse the
   * session. */
  const rollBack = async (current: Context, failure: unknown) => {
    try {
      await current.execute(sql.raw("ROLLBACK"), "run");
    } catch {
      current.discard = true;
    }
    return failure;
  };
  /** Runs reads in one consistent read-only view without the authority lock:
   * REPEATABLE READ READ ONLY on PostgreSQL, a deferred transaction on SQLite.
   * Inside a transaction or snapshot it runs inline, in that view. Writes and
   * authority transactions inside it are refused in both cases. */
  const snapshot = <T>(operation: () => Promise<T>): Promise<T> => {
    const readOnly = () => readOnlyScope.run(true, operation);
    if (context.getStore()?.transaction) return connected(readOnly);
    return connected(async (current) => {
      await current.execute(
        sql.raw(
          backend === "sqlite"
            ? "BEGIN DEFERRED"
            : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
        ),
        "run",
      );
      current.transaction = true;
      try {
        if (backend === "postgresql")
          await current.execute(
            sql`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true), set_config('idle_in_transaction_session_timeout', ${String(transactionIdleMs)}, true)`,
            "all",
          );
        const result = await readOnly();
        await current.execute(sql.raw("COMMIT"), "run");
        return result;
      } catch (error) {
        throw await rollBack(current, transactionFailure(current, error));
      } finally {
        current.transaction = false;
      }
    });
  };
  const mutation = <T>(
    operation: (current: Context) => Promise<T>,
  ): Promise<T> => {
    if (readOnlyScope.getStore())
      return Promise.reject(new Error("ReadOnlyTransaction"));
    return operationFence.getStore()
      ? transact(() => connected(operation))
      : connected(operation);
  };
  const databaseTime = async (): Promise<number> => {
    const result = await connected((current) =>
      current.execute(
        backend === "sqlite"
          ? sql`SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now`
          : sql`SELECT CAST(extract(epoch FROM clock_timestamp()) * 1000 AS BIGINT) AS now`,
        "all",
      ),
    );
    const now = (result.rows[0] as { now: number }).now;
    if (!Number.isSafeInteger(now)) throw new Error("InvalidDatabaseClock");
    return now;
  };
  const assertOperationFence = async (claim: OperationClaim): Promise<void> => {
    const row = (
      await executor.read("authority_operations", {
        where: and(
          eq(tables.authority_operations.id, claim.operationId),
          eq(tables.authority_operations.worker_id, claim.workerId),
          eq(tables.authority_operations.attempt_id, claim.attemptId),
          eq(tables.authority_operations.fence, claim.fence),
        ),
        limit: 1,
      })
    )[0];
    if (
      !row ||
      row.state !== "running" ||
      (row.lease_expires_at ?? 0) <= (await databaseTime())
    )
      throw new DomainError(
        "OperationLeaseLost",
        409,
        "The operation owner changed; retry after reconciliation",
      );
  };
  const checkOperationFence = async () => {
    const claim = operationFence.getStore();
    if (claim) await assertOperationFence(claim);
  };
  const tables = backend === "sqlite" ? sqliteSchema : postgresSchema;
  const executor: DatabaseExecutor = {
    backend,
    tables,
    transact,
    snapshot,
    databaseTime,
    assertOperationFence,
    withOperationFence(claim, operation) {
      const current = operationFence.getStore();
      if (
        current &&
        (current.operationId !== claim.operationId ||
          current.workerId !== claim.workerId ||
          current.attemptId !== claim.attemptId ||
          current.fence !== claim.fence)
      )
        throw new DomainError(
          "OperationScopeMismatch",
          409,
          "Nested work must use the current operation",
        );
      return operationFence.run(claim, operation);
    },
    async read<K extends TableName>(
      name: K,
      options: SelectOptions = {},
    ): Promise<StoredRow<K>[]> {
      return connected(async (current) => {
        const query =
          current.backend === "sqlite"
            ? current.orm
                .select()
                .from(sqliteSchema[name] as SQLiteTable)
                .where(options.where)
                .orderBy(...(options.orderBy ?? []))
                .$dynamic()
            : current.orm
                .select()
                .from(postgresSchema[name] as PgTable)
                .where(options.where)
                .orderBy(...(options.orderBy ?? []))
                .$dynamic();
        const rows: unknown =
          options.limit === undefined
            ? await query
            : await query.limit(options.limit);
        // The checked table-name mapping selects the same declared fields on
        // both dialects. Dynamic dispatch cannot retain the generic row in TS.
        return rows as StoredRow<K>[];
      });
    },
    async countBy<K extends TableName>(
      name: K,
      by: Column,
      where?: SQL,
    ): Promise<Map<unknown, number>> {
      return connected(async (current) => {
        // Selected and grouped as SQL, so one field list serves the query
        // builders of both dialects. `mapWith(by)` decodes the keys as
        // `read` decodes that column.
        const column = sql`${by}`.mapWith(by);
        const fields = { value: column, rows: count() };
        const rows =
          current.backend === "sqlite"
            ? await current.orm
                .select(fields)
                .from(sqliteSchema[name] as SQLiteTable)
                .where(where)
                .groupBy(column)
            : await current.orm
                .select(fields)
                .from(postgresSchema[name] as PgTable)
                .where(where)
                .groupBy(column);
        return new Map(
          rows.map((row): [unknown, number] => [row.value, row.rows]),
        );
      });
    },
    async insert<K extends TableName>(
      name: K,
      value: NewRow<K> | NewRow<K>[],
      options = {} as { ignoreConflict?: boolean },
    ) {
      // `values` is overloaded for one row or an array, and a union argument
      // matches neither. Pass an array; Drizzle wraps a single row the same
      // way, so its SQL is unchanged.
      const rows: NewRow<K>[] = Array.isArray(value) ? value : [value];
      await mutation(async (current) => {
        const query =
          current.backend === "sqlite"
            ? current.orm.insert(sqliteSchema[name] as SQLiteTable).values(rows)
            : current.orm.insert(postgresSchema[name] as PgTable).values(rows);
        if (options.ignoreConflict) await query.onConflictDoNothing();
        else await query;
      });
    },
    async update<K extends TableName>(
      name: K,
      value: Partial<{ [P in keyof NewRow<K>]: NewRow<K>[P] | SQL }>,
      where: SQL,
    ) {
      return mutation(async (current) => {
        const result =
          current.backend === "sqlite"
            ? await current.orm
                .update(sqliteSchema[name] as SQLiteTable)
                .set(value)
                .where(where)
                .returning({ changed: sql<number>`1` })
            : await current.orm
                .update(postgresSchema[name] as PgTable)
                .set(value)
                .where(where)
                .returning({ changed: sql<number>`1` });
        return result.length;
      });
    },
    async remove(name, where) {
      return mutation(async (current) => {
        const result =
          current.backend === "sqlite"
            ? await current.orm
                .delete(sqliteSchema[name] as SQLiteTable)
                .where(where)
                .returning({ changed: sql<number>`1` })
            : await current.orm
                .delete(postgresSchema[name] as PgTable)
                .where(where)
                .returning({ changed: sql<number>`1` });
        return result.length;
      });
    },
    execute(query, mode = "all") {
      return mutation((current) => current.execute(query, mode));
    },
  };
  // Serialized Drizzle Kit schema bootstrap and forward-only migrations.
  // SQLite serializes via openDatabase + runConnection; PostgreSQL takes a
  // schema-scoped session advisory lock around Drizzle's migrate() transaction.
  const ddl = await readFile(
    new URL(`./schema/${backend}.sql`, import.meta.url),
    "utf8",
  );
  const identity = createHash("sha256").update(ddl).digest("hex");
  const migrationsFolder = fileURLToPath(
    new URL(`./migrations/${backend}`, import.meta.url),
  );
  const migrationsTable = "__drizzle_migrations";
  const localMigrations = readMigrationFiles({ migrationsFolder });
  const schemaConflict = (
    message = "Database schema does not match this application",
  ) => new DomainError("SchemaConflict", 500, message);
  const assertAppliedMigrationsMatch = (
    applied: { hash: string; name: string | null }[],
    mode: "exact" | "strict-prefix",
  ) => {
    const lengthOk =
      mode === "exact"
        ? applied.length === localMigrations.length
        : applied.length < localMigrations.length;
    if (!lengthOk) throw schemaConflict();
    for (let index = 0; index < applied.length; index++) {
      const expected = localMigrations[index];
      const found = applied[index];
      const mismatch =
        !expected ||
        !found ||
        found.hash !== expected.hash ||
        (found.name !== null && found.name !== expected.name);
      if (mismatch) throw schemaConflict();
    }
  };
  const isValidAuthorityPhase = (
    phases: { id: number; phase: string; generation: number }[],
  ): boolean => {
    if (phases.length !== 1 || phases[0]?.id !== 1) return false;
    const generation = Number(phases[0].generation);
    return (
      (phases[0].phase === "bootstrap" && generation === 1) ||
      (phases[0].phase === "registry-serving" && generation === 2)
    );
  };
  const verifyAuthorityPhase = async (current: Context) => {
    const phases = (
      await current.execute(
        sql`SELECT id,phase,generation FROM authority_phase`,
        "all",
      )
    ).rows as { id: number; phase: string; generation: number }[];
    if (!isValidAuthorityPhase(phases))
      throw schemaConflict("Database authority phase is invalid");
  };
  const acquirePgMigrationLock = async (
    current: Context,
  ): Promise<string | undefined> => {
    if (current.backend !== "postgresql") return undefined;
    const schemaRows = (
      await current.execute(sql`SELECT current_schema() AS schema`, "all")
    ).rows as { schema: string }[];
    const pgSchema = schemaRows[0]?.schema;
    if (!pgSchema)
      throw schemaConflict("Database schema could not be resolved");
    await current.execute(
      sql`SELECT pg_advisory_lock(727014682, hashtext(coalesce(current_schema(), '')))`,
      "all",
    );
    return pgSchema;
  };
  const releasePgMigrationLock = async (current: Context) => {
    if (current.backend !== "postgresql") return;
    await current
      .execute(
        sql`SELECT pg_advisory_unlock(727014682, hashtext(coalesce(current_schema(), '')))`,
        "all",
      )
      .catch(() => {});
  };
  const assertSqliteIntegrityClean = async (current: Context) => {
    if (current.backend !== "sqlite") return;
    let rows: { quick_check?: unknown }[];
    try {
      rows = (await current.execute(sql`PRAGMA quick_check(1)`, "all"))
        .rows as { quick_check?: unknown }[];
    } catch {
      throw new Error("DatabaseIntegrityConflict");
    }
    if (rows.length !== 1 || rows[0]?.quick_check !== "ok")
      throw new Error("DatabaseIntegrityConflict");
  };
  const assertSqliteForeignKeysClean = async (current: Context) => {
    if (current.backend !== "sqlite") return;
    const violations = (
      await current.execute(sql`PRAGMA foreign_key_check`, "all")
    ).rows;
    if (violations.length)
      throw schemaConflict("Database foreign key check failed");
  };
  const runDrizzleMigrate = async (current: Context, pgSchema?: string) => {
    if (current.backend === "sqlite") {
      // SQLite ignores `PRAGMA foreign_keys = OFF` inside a transaction, so
      // table-rebuild migrations (such as adding CHECK/UNIQUE constraints)
      // require pausing FK enforcement outside migrateSync() and checking
      // integrity immediately after commit.
      await current.execute(sql`PRAGMA foreign_keys = OFF`, "run");
      try {
        sqliteMigrate(current.orm, { migrationsFolder, migrationsTable });
        await assertSqliteForeignKeysClean(current);
      } finally {
        await current.execute(sql`PRAGMA foreign_keys = ON`, "run");
      }
      return;
    }
    await postgresMigrate(current.orm, {
      migrationsFolder,
      migrationsSchema: pgSchema!,
      migrationsTable,
    });
  };
  // Pre-migrator schema_identity hashes that correspond to an exact prefix of
  // localMigrations:
  //   1: 104c7d17 (PR #88..#101) — matches localMigrations[0] (baseline)
  //   2: b2728030 (TECH-690 B1, PR #97..#100) — baseline + account_departures
  const preMigratorDepartureIdentity =
    backend === "sqlite"
      ? "1fb66f2d39d0c8fe435014fa16417e86a0539fbc8fa4841e8ba8c934825a43c6"
      : "c9f51408aa9eae2d6a41772af9df82a191e2dba46054c8292cba79be54a9b8ec";
  // Databases initialized on PR #102 (4392754d) already contain the full
  // baseline + account_departures + admin_interface schema under a two-entry
  // Drizzle ledger. Recognize that exact pair and normalize it to the three
  // canonical migration records without replaying DDL.
  const pr102ExportedIdentity =
    backend === "sqlite"
      ? "95def1b10da9cba740ca7fe57ca8093c48ff9fead5ce161f826c3566273ec9b3"
      : "7e98da4259e81f867dbe3178e463a29e12ead3e6dee139ae9471fc6f54852926";
  const legacyPr102Migrations: readonly { name: string; hash: string }[] =
    backend === "sqlite"
      ? [
          {
            name: "20261209095345_baseline",
            hash: "1fb66f2d39d0c8fe435014fa16417e86a0539fbc8fa4841e8ba8c934825a43c6",
          },
          {
            name: "20261209095348_admin_interface",
            hash: "2caebf599c3bba949615bee9e384638c8dcae3c92900d7adffb0832fd1033d2d",
          },
        ]
      : [
          {
            name: "20261209095346_baseline",
            hash: "c9f51408aa9eae2d6a41772af9df82a191e2dba46054c8292cba79be54a9b8ec",
          },
          {
            name: "20261209095349_admin_interface",
            hash: "f50e2d7b5bdc8a54f4a23e65b6e674e87a73101cfc6654081ecca95e53403b98",
          },
        ];
  const isLegacyPr102History = (
    applied: { hash: string; name: string | null }[],
  ): boolean =>
    applied.length === legacyPr102Migrations.length &&
    legacyPr102Migrations.every(
      (expected, index) =>
        applied[index]?.hash === expected.hash &&
        applied[index]?.name === expected.name,
    );
  const preMigratorSeedCount = (currentIdentity: string): number | null => {
    if (currentIdentity === localMigrations[0]?.hash) return 1;
    if (
      localMigrations.length >= 2 &&
      currentIdentity === preMigratorDepartureIdentity
    )
      return 2;
    return null;
  };
  const readAppliedDrizzleMigrations = async (
    current: Context,
    pgSchema?: string,
  ): Promise<{ hash: string; name: string | null }[] | null> => {
    const checkSql =
      current.backend === "sqlite"
        ? sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${migrationsTable}`
        : sql`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ${migrationsTable}`;
    const check = (await current.execute(checkSql, "all")).rows;
    if (!check.length) return null;
    const selectSql =
      current.backend === "sqlite"
        ? sql`SELECT hash, name FROM ${sql.identifier(migrationsTable)} ORDER BY id`
        : sql`SELECT hash, name FROM ${sql.identifier(pgSchema!)}.${sql.identifier(migrationsTable)} ORDER BY id`;
    return (await current.execute(selectSql, "all")).rows as {
      hash: string;
      name: string | null;
    }[];
  };
  const writeMigrationRecords = async (
    current: Context,
    count: number,
    replaceExisting: boolean,
    pgSchema?: string,
  ) => {
    const records = localMigrations.slice(0, count);
    if (records.length !== count || !records.length)
      throw schemaConflict("Database baseline migration is missing");
    await current.execute(sql`BEGIN`, "run");
    try {
      if (current.backend === "sqlite") {
        const tableId = sql.identifier(migrationsTable);
        await current.execute(
          sql`CREATE TABLE IF NOT EXISTS ${tableId} (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)`,
          "run",
        );
        if (replaceExisting)
          await current.execute(sql`DELETE FROM ${tableId}`, "run");
        const appliedAt = new Date().toISOString();
        const values = sql.join(
          records.map(
            (record) =>
              sql`(${record.hash}, ${record.folderMillis}, ${record.name}, ${appliedAt})`,
          ),
          sql`, `,
        );
        await current.execute(
          sql`INSERT INTO ${tableId} ("hash", "created_at", "name", "applied_at") VALUES ${values}`,
          "run",
        );
      } else {
        const tableRef = sql`${sql.identifier(pgSchema!)}.${sql.identifier(migrationsTable)}`;
        await current.execute(
          sql`CREATE TABLE IF NOT EXISTS ${tableRef} (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint, name text, applied_at timestamp with time zone DEFAULT now())`,
          "run",
        );
        if (replaceExisting)
          await current.execute(sql`DELETE FROM ${tableRef}`, "run");
        const values = sql.join(
          records.map(
            (record) =>
              sql`(${record.hash}, ${record.folderMillis}, ${record.name})`,
          ),
          sql`, `,
        );
        await current.execute(
          sql`INSERT INTO ${tableRef} ("hash", "created_at", "name") VALUES ${values}`,
          "run",
        );
      }
      await current.execute(sql`COMMIT`, "run");
    } catch (error) {
      await current.execute(sql`ROLLBACK`, "run").catch(() => {});
      throw error;
    }
  };
  // Bookkeeping for an upgrade in flight. Drizzle commits the migrations in its
  // own transaction, so a stop before schema_identity is advanced would leave a
  // complete ledger under a foreign-looking identity. The release records what
  // it upgrades from before migrating; the complete-ledger branch of
  // upgradeExistingSchema accepts a differing identity only for a matching record.
  const recordCutoverIntent = async (
    current: Context,
    fromIdentity: string,
  ) => {
    await current.execute(
      sql`INSERT INTO schema_identity_cutover(version, from_identity, to_identity) VALUES (1, ${fromIdentity}, ${identity}) ON CONFLICT (version) DO UPDATE SET from_identity = excluded.from_identity, to_identity = excluded.to_identity`,
      "run",
    );
  };
  const cutoverWasRecorded = async (
    current: Context,
    currentIdentity: string,
  ): Promise<boolean> => {
    const rows = (
      await current.execute(
        sql`SELECT from_identity, to_identity FROM schema_identity_cutover WHERE version = 1`,
        "all",
      )
    ).rows as { from_identity: string; to_identity: string }[];
    return (
      rows.length === 1 &&
      rows[0]?.from_identity === currentIdentity &&
      rows[0]?.to_identity === identity
    );
  };
  const upgradeExistingSchema = async (
    current: Context,
    currentIdentity: string,
    pgSchema?: string,
  ) => {
    const migrateRecordingIntent = async () => {
      await recordCutoverIntent(current, currentIdentity);
      await runDrizzleMigrate(current, pgSchema);
    };
    const applied = await readAppliedDrizzleMigrations(current, pgSchema);
    const seedCount = preMigratorSeedCount(currentIdentity);
    if (!applied?.length) {
      if (seedCount === null) throw schemaConflict();
      await assertSqliteForeignKeysClean(current);
      await writeMigrationRecords(current, seedCount, false, pgSchema);
      await migrateRecordingIntent();
    } else if (
      currentIdentity === pr102ExportedIdentity &&
      localMigrations.length > 3 &&
      isLegacyPr102History(applied)
    ) {
      await assertSqliteForeignKeysClean(current);
      await writeMigrationRecords(current, 3, true, pgSchema);
      await migrateRecordingIntent();
    } else if (applied.length === localMigrations.length) {
      // Allow completing an interrupted baseline upgrade whose migrations
      // committed before schema_identity was updated, or an upgrade whose
      // recorded intent matches; still reject tampered IDs and SQLite
      // foreign-key violations.
      assertAppliedMigrationsMatch(applied, "exact");
      if (
        seedCount === null &&
        !(await cutoverWasRecorded(current, currentIdentity))
      )
        throw schemaConflict();
      await assertSqliteForeignKeysClean(current);
    } else {
      assertAppliedMigrationsMatch(applied, "strict-prefix");
      await assertSqliteForeignKeysClean(current);
      await migrateRecordingIntent();
    }
    await current.execute(sql`BEGIN`, "run");
    try {
      await current.execute(
        sql`UPDATE schema_identity SET identity = ${identity} WHERE version = 1 AND identity = ${currentIdentity}`,
        "run",
      );
      await current.execute(
        sql`DELETE FROM schema_identity_cutover WHERE version = 1`,
        "run",
      );
      await current.execute(sql`COMMIT`, "run");
    } catch (error) {
      await current.execute(sql`ROLLBACK`, "run").catch(() => {});
      throw error;
    }
  };
  const reconcileExistingDatabase = async (
    current: Context,
    existing: { version: number; identity: string }[],
    pgSchema?: string,
  ) => {
    if (existing.length !== 1 || existing[0]?.version !== 1)
      throw schemaConflict();
    // Validate authority_phase before running migrations or updating identity
    // so an invalid phase never mutates the database or invalidates older nodes.
    await verifyAuthorityPhase(current);
    const currentIdentity = existing[0].identity;
    if (currentIdentity === identity) {
      const applied = await readAppliedDrizzleMigrations(current, pgSchema);
      if (!applied) throw schemaConflict();
      if (
        currentIdentity === pr102ExportedIdentity &&
        localMigrations.length === 3 &&
        isLegacyPr102History(applied)
      ) {
        await assertSqliteForeignKeysClean(current);
        await writeMigrationRecords(current, 3, true, pgSchema);
        return;
      }
      assertAppliedMigrationsMatch(applied, "exact");
      await assertSqliteForeignKeysClean(current);
      return;
    }
    await upgradeExistingSchema(current, currentIdentity, pgSchema);
  };
  const finalizeFreshDatabase = async (current: Context) => {
    await current.execute(sql`BEGIN`, "run");
    try {
      await current.execute(
        sql`INSERT INTO authority_phase(id,phase,generation) VALUES (1,'bootstrap',1) ON CONFLICT (id) DO NOTHING`,
        "run",
      );
      await verifyAuthorityPhase(current);
      await current.execute(
        sql`INSERT INTO schema_identity(version,identity) VALUES (1,${identity})`,
        "run",
      );
      await current.execute(sql`COMMIT`, "run");
    } catch (error) {
      await current.execute(sql`ROLLBACK`, "run").catch(() => {});
      throw error;
    }
  };
  try {
    await runConnection(async (current) => {
      await assertSqliteIntegrityClean(current);
      const pgSchema = await acquirePgMigrationLock(current);
      try {
        await current.execute(
          sql`CREATE TABLE IF NOT EXISTS schema_identity (version INTEGER PRIMARY KEY, identity TEXT NOT NULL)`,
          "run",
        );
        await current.execute(
          sql`CREATE TABLE IF NOT EXISTS schema_identity_cutover (version INTEGER PRIMARY KEY, from_identity TEXT NOT NULL, to_identity TEXT NOT NULL)`,
          "run",
        );
        const existing = (
          await current.execute(
            sql`SELECT version,identity FROM schema_identity`,
            "all",
          )
        ).rows as { version: number; identity: string }[];
        if (existing.length) {
          await reconcileExistingDatabase(current, existing, pgSchema);
          return;
        }
        await runDrizzleMigrate(current, pgSchema);
        await finalizeFreshDatabase(current);
      } finally {
        await releasePgMigrationLock(current);
      }
    });
  } catch (error) {
    await closeDriver();
    throw error;
  }
  const stateWhere = (namespace: string, key: unknown) =>
    and(
      eq(tables.key_value_state.namespace, namespace),
      eq(tables.key_value_state.key, String(key)),
    )!;
  const get = async (namespace: string, key: unknown): Promise<unknown> => {
    const row = (
      await executor.read("key_value_state", {
        where: stateWhere(namespace, key),
        limit: 1,
      })
    )[0];
    return row ? deserialize(row.value) : null;
  };
  const runChunks = async <T>(
    items: readonly T[],
    size: number,
    run: (chunk: readonly T[]) => Promise<void>,
  ): Promise<void> => {
    const step = async (offset: number): Promise<void> => {
      if (offset >= items.length) return;
      await run(items.slice(offset, offset + size));
      await step(offset + size);
    };
    await step(0);
  };
  const getMany = async (
    namespace: string,
    keys: Iterable<unknown>,
  ): Promise<{ key: string; value: unknown }[]> => {
    const unique = [...new Set(Array.from(keys, String))];
    if (!unique.length) return [];
    const collected: { key: string; value: unknown }[] = [];
    await runChunks(unique, 500, async (chunk) => {
      const rows = await executor.read("key_value_state", {
        where: and(
          eq(tables.key_value_state.namespace, namespace),
          inArray(tables.key_value_state.key, [...chunk]),
        ),
        orderBy: [asc(tables.key_value_state.key)],
      });
      collected.push(
        ...rows.map((row) => ({
          key: row.key,
          value: deserialize(row.value),
        })),
      );
    });
    return collected;
  };
  const list = async (
    namespace: string,
  ): Promise<{ key: string; value: unknown }[]> =>
    (
      await executor.read("key_value_state", {
        where: eq(tables.key_value_state.namespace, namespace),
        orderBy: [asc(tables.key_value_state.key)],
      })
    ).map((row) => ({ key: row.key, value: deserialize(row.value) }));
  /** Read only the namespace rows whose JSON string at `path` equals `expected`.
   * Prefilters as stored text (like `oauth-state-rows.ts`) so PostgreSQL never
   * parses client-chosen strings containing `\u0000` or lone surrogates as
   * jsonb, then verifies the exact path and string value after deserializing. */
  const listWhereField = async (
    namespace: string,
    path: readonly string[],
    expected: string,
  ): Promise<{ key: string; value: unknown }[]> => {
    if (
      !path.length ||
      !path.every((segment) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(segment))
    )
      throw new Error("InvalidStateField");
    const leaf = `"${path.at(-1)}":${serialize(expected)}`;
    const value = tables.key_value_state.value;
    const match =
      backend === "sqlite"
        ? sql`instr(${value}, ${leaf}) > 0`
        : sql`strpos(${value}, ${leaf}) > 0`;
    const rows = await executor.read("key_value_state", {
      where: and(eq(tables.key_value_state.namespace, namespace), match)!,
      orderBy: [asc(tables.key_value_state.key)],
    });
    const matched: { key: string; value: unknown }[] = [];
    for (const row of rows) {
      const decoded = deserialize(row.value);
      let current: unknown = decoded;
      for (const segment of path) {
        if (!current || typeof current !== "object" || Array.isArray(current)) {
          current = undefined;
          break;
        }
        current = (current as Record<string, unknown>)[segment];
      }
      if (current === expected) matched.push({ key: row.key, value: decoded });
    }
    return matched;
  };
  /** Whether the namespace has any row, without reading the rows. */
  const has = async (namespace: string): Promise<boolean> =>
    (
      await executor.read("key_value_state", {
        where: eq(tables.key_value_state.namespace, namespace),
        limit: 1,
      })
    ).length > 0;
  // Better Auth's public adapter factory is wrapped at the database boundary.
  // Its operations and transaction callback use the identical connection gate
  // and transaction-scoped Drizzle object as authority mutations.
  const authenticationAdapter = (options: BetterAuthOptions) => {
    const schema = backend === "sqlite" ? sqliteSchema : postgresSchema;
    const make = (orm: Orm) =>
      drizzleAdapter(orm, {
        provider: backend === "sqlite" ? "sqlite" : "pg",
        schema,
        transaction: false,
      })(options);
    // Preserve the provider adapter's schema-check metadata and non-method fields.
    const prototype = make(
      backend === "sqlite" ? sqliteDrizzle.mock() : postgresDrizzle.mock(),
    );
    return new Proxy(prototype, {
      get(target, property, receiver) {
        if (property === "transaction")
          return <T>(operation: (adapter: typeof prototype) => Promise<T>) =>
            transact(() => operation(authenticationAdapter(options)));
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) =>
          mutation(async (current) => {
            const method: unknown = Reflect.get(make(current.orm), property);
            if (typeof method !== "function")
              throw new Error("InvalidAuthenticationAdapterOperation");
            return (await Reflect.apply(
              method,
              make(current.orm),
              args,
            )) as unknown;
          });
      },
    });
  };
  const boundedProbe = (
    timeoutMs: number,
    bootstrap: boolean,
  ): Promise<boolean> => {
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 10_000 ||
      closing
    )
      return Promise.resolve(false);
    let flight = bootstrap ? bootstrapProbeFlight : probeFlight;
    if (!flight) {
      const deadline = performance.now() + timeoutMs;
      flight = Promise.resolve()
        .then(() => probeDriver(deadline, bootstrap))
        .catch(() => false)
        .finally(() => {
          if (bootstrap) bootstrapProbeFlight = undefined;
          else probeFlight = undefined;
        });
      if (bootstrap) bootstrapProbeFlight = flight;
      else probeFlight = flight;
    }
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<boolean>((done) => {
      timer = setTimeout(() => done(false), timeoutMs);
    });
    return Promise.race([flight, timeout]).finally(() => clearTimeout(timer));
  };
  return {
    ...executor,
    schema: { version: 1, pending: 0 },
    schemaIdentity: {
      backend,
      identity,
      migrations: localMigrations.length,
      head: localMigrations.at(-1)?.name ?? null,
    },
    authenticationAdapter,
    probe(timeoutMs: number): Promise<boolean> {
      return boundedProbe(timeoutMs, false);
    },
    probeBootstrap(timeoutMs: number): Promise<boolean> {
      return boundedProbe(timeoutMs, true);
    },
    deviceAccountMemberships: createDeviceAccountMemberships(executor),
    get,
    getMany,
    has,
    list,
    listWhereField,
    async set(namespace: string, key: unknown, value: unknown) {
      await mutation(async (current) => {
        const values = { namespace, key: String(key), value: serialize(value) };
        if (current.backend === "sqlite")
          await current.orm
            .insert(sqliteSchema.key_value_state)
            .values(values)
            .onConflictDoUpdate({
              target: [
                sqliteSchema.key_value_state.namespace,
                sqliteSchema.key_value_state.key,
              ],
              set: { value: values.value },
            });
        else
          await current.orm
            .insert(postgresSchema.key_value_state)
            .values(values)
            .onConflictDoUpdate({
              target: [
                postgresSchema.key_value_state.namespace,
                postgresSchema.key_value_state.key,
              ],
              set: { value: values.value },
            });
      });
    },
    async setMany(
      namespace: string,
      entries: Iterable<{ key: unknown; value: unknown }>,
    ) {
      const unique = Array.from(
        new Map(
          Array.from(entries, ({ key, value }) => [
            String(key),
            { namespace, key: String(key), value: serialize(value) },
          ]),
        ).values(),
      );
      if (!unique.length) return;
      await runChunks(unique, 500, async (chunk) => {
        await mutation(async (current) => {
          const rows = [...chunk];
          if (current.backend === "sqlite")
            await current.orm
              .insert(sqliteSchema.key_value_state)
              .values(rows)
              .onConflictDoUpdate({
                target: [
                  sqliteSchema.key_value_state.namespace,
                  sqliteSchema.key_value_state.key,
                ],
                set: { value: sql`excluded.value` },
              });
          else
            await current.orm
              .insert(postgresSchema.key_value_state)
              .values(rows)
              .onConflictDoUpdate({
                target: [
                  postgresSchema.key_value_state.namespace,
                  postgresSchema.key_value_state.key,
                ],
                set: { value: sql`excluded.value` },
              });
        });
      });
    },
    async delete(namespace: string, key: unknown) {
      await executor.remove("key_value_state", stateWhere(namespace, key));
    },
    async deleteMany(namespace: string, keys: Iterable<unknown>) {
      const unique = [...new Set(Array.from(keys, String))];
      if (!unique.length) return;
      await runChunks(unique, 500, async (chunk) => {
        await executor.remove(
          "key_value_state",
          and(
            eq(tables.key_value_state.namespace, namespace),
            inArray(tables.key_value_state.key, [...chunk]),
          )!,
        );
      });
    },
    /** Delete, in one statement, a namespace's rows whose numeric JSON `field`
     * is below `cutoff`. Rows without that field are kept. */
    async deleteStateBefore(namespace: string, field: string, cutoff: number) {
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(field))
        throw new Error("InvalidStateField");
      const value = tables.key_value_state.value;
      const jsonPath = `$.${field}`;
      const stored =
        backend === "sqlite"
          ? sql`(CASE WHEN json_type(${value}, ${jsonPath}) IN ('integer', 'real') THEN json_extract(${value}, ${jsonPath}) END)`
          : sql`(CASE WHEN jsonb_typeof(${value}::jsonb -> ${field}) = 'number' THEN (${value}::jsonb ->> ${field})::numeric END)`;
      await executor.remove(
        "key_value_state",
        and(
          eq(tables.key_value_state.namespace, namespace),
          lt(stored, cutoff),
        )!,
      );
    },
    async admitServiceCredential({
      did,
      jti,
      expiresAt,
      now,
    }: {
      did: string;
      jti?: string;
      expiresAt: number;
      now: number;
    }) {
      return transact(async () => {
        for (const row of await list("service-replay")) {
          const value = row.value as { expiresAt: number };
          if (value.expiresAt < now)
            await executor.remove(
              "key_value_state",
              stateWhere("service-replay", row.key),
            );
        }
        if (!jti) return true;
        const key = JSON.stringify([did, jti]);
        if (await get("service-replay", key)) return false;
        await executor.insert("key_value_state", {
          namespace: "service-replay",
          key,
          value: serialize({ expiresAt }),
        });
        return true;
      });
    },
    async pendingCounts() {
      const phasePending = (value: unknown) =>
        typeof value !== "object" ||
        !value ||
        !("phase" in value) ||
        value.phase !== "complete";
      return {
        account: (await list("operations")).filter((row) =>
          phasePending(row.value),
        ).length,
        managedMigration: (await list("migration:operations")).filter(
          (row) =>
            phasePending(row.value) &&
            (row.value as { phase?: string }).phase !== "refused",
        ).length,
        externalMigration: (
          await executor.read("migration_reservations", {
            where: ne(tables.migration_reservations.state, "complete"),
          })
        ).length,
        externalWorkflow: (await executor.read("migration_workflow")).filter(
          (row) => phasePending(JSON.parse(row.value) as unknown),
        ).length,
        mail: (
          await executor.read("mail_outbox", {
            where: inArray(tables.mail_outbox.state, ["queued", "sending"]),
          })
        ).length,
      };
    },
    async diagnosticsSummary() {
      const [
        mailRows,
        externalAttempts,
        pendingOps,
        activeDrains,
        activeDepartureHoldCount,
        takedownPending,
        hosts,
        healthRows,
        policyRows,
      ] = await executor.snapshot(async () => {
        const [
          mail,
          attempts,
          ops,
          drains,
          holds,
          takedown,
          hostRows,
          health,
          policies,
        ] = await Promise.all([
          executor.read("mail_outbox"),
          executor.read("external_operation_attempts", {
            where: inArray(tables.external_operation_attempts.state, [
              "dispatched",
              "recovery-approved",
            ]),
          }),
          executor.read("authority_operations", {
            where: eq(tables.authority_operations.pending, true),
          }),
          executor.read("pds_host_drains", {
            where: eq(tables.pds_host_drains.state, "active"),
          }),
          executor.read("account_departure_holds"),
          executor.read("accounts", {
            where: eq(tables.accounts.takedown_sync_pending, true),
          }),
          executor.read("pds_hosts"),
          executor.read("pds_host_health"),
          executor.read("pds_host_verifier_policies"),
        ]);
        let activeHolds = 0;
        if (holds.length > 0) {
          const heldDids = [...new Set(holds.map((hold) => hold.did))];
          const heldAccounts = await executor.read("accounts", {
            where: inArray(tables.accounts.did, heldDids),
          });
          const generationByDid = new Map(
            heldAccounts.map((row) => [row.did, row.hosting_generation]),
          );
          for (const hold of holds) {
            if (generationByDid.get(hold.did) === hold.hosting_generation)
              activeHolds++;
          }
        }
        return [
          mail,
          attempts,
          ops,
          drains,
          activeHolds,
          takedown,
          hostRows,
          health,
          policies,
        ] as const;
      });
      const healthByHost = new Map(healthRows.map((row) => [row.host_id, row]));
      const policyByHost = new Map(policyRows.map((row) => [row.host_id, row]));
      let healthy = 0;
      let unhealthy = 0;
      let unprobed = 0;
      let placementEnabled = 0;
      for (const host of hosts) {
        if (host.association === "associated" && host.lifecycle === "enabled")
          placementEnabled++;
        const health = healthByHost.get(host.id);
        const policy = policyByHost.get(host.id);
        const isCurrentObservation =
          host.association === "associated" &&
          host.active_revision !== null &&
          health !== undefined &&
          health.observed_at !== null &&
          health.revision === host.active_revision &&
          policy !== undefined &&
          policy.revision === health.revision &&
          policy.generation === health.policy_generation &&
          policy.fingerprint === health.policy_fingerprint;
        if (!isCurrentObservation || health.state === "unknown") unprobed++;
        else if (health.state === "healthy") healthy++;
        else unhealthy++;
      }
      return {
        mail: {
          queued: mailRows.filter((row) => row.state === "queued").length,
          sending: mailRows.filter((row) => row.state === "sending").length,
          failed: mailRows.filter((row) => row.state === "failed").length,
          deliveryUncertain: mailRows.filter(
            (row) => row.delivery_uncertain === true,
          ).length,
        },
        recovery: {
          uncertainExternalAttempts: externalAttempts.filter(
            (row) => row.state === "dispatched",
          ).length,
          recoveryApprovedAttempts: externalAttempts.filter(
            (row) => row.state === "recovery-approved",
          ).length,
          pendingAuthorityOperations: pendingOps.length,
          activeDrains: activeDrains.length,
          departureHolds: activeDepartureHoldCount,
          takedownSyncPending: takedownPending.length,
        },
        pdsFleet: {
          total: hosts.length,
          healthy,
          unhealthy,
          unprobed,
          placementEnabled,
        },
      };
    },
    async pendingDiagnostics({ limit = 50 }: { limit?: number } = {}) {
      const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
      const [externalRows, pendingOps, admissions, mailRows] =
        await executor.snapshot(() =>
          Promise.all([
            executor.read("external_operation_attempts", {
              where: inArray(tables.external_operation_attempts.state, [
                "dispatched",
                "recovery-approved",
              ]),
              orderBy: [desc(tables.external_operation_attempts.updated_at)],
              limit: bounded,
            }),
            executor.read("authority_operations", {
              where: eq(tables.authority_operations.pending, true),
              orderBy: [desc(tables.authority_operations.updated_at)],
              limit: bounded,
            }),
            executor.read("operation_admissions"),
            executor.read("mail_outbox", {
              orderBy: [desc(tables.mail_outbox.created_at)],
            }),
          ]),
        );
      const resourceByOp = new Map<string, string>();
      for (const admission of admissions)
        if (!resourceByOp.has(admission.operation_id))
          resourceByOp.set(admission.operation_id, admission.resource);
      const parseAuthorization = (
        raw: string | null,
      ): { id: string; version: number; action: string } | null => {
        if (!raw) return null;
        try {
          const parsed = JSON.parse(raw) as unknown;
          const latest = Array.isArray(parsed) ? parsed.at(-1) : null;
          if (
            latest &&
            typeof latest === "object" &&
            "id" in latest &&
            "version" in latest &&
            "action" in latest &&
            typeof latest.id === "string" &&
            typeof latest.version === "number" &&
            typeof latest.action === "string"
          )
            return {
              id: latest.id,
              version: latest.version,
              action: latest.action,
            };
        } catch {
          return null;
        }
        return null;
      };
      const attentionMail = mailRows
        .filter(
          (row) => row.state === "failed" || row.delivery_uncertain === true,
        )
        .slice(0, bounded)
        .map((row) => ({
          id: row.id,
          purpose: row.purpose,
          messageKind: row.message_kind,
          state: row.state,
          attempts: row.attempt_count,
          deliveryUncertain: row.delivery_uncertain === true,
          lastErrorCode: row.last_error_code,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
        }));
      return {
        uncertainAttempts: externalRows.map((row) => ({
          externalAttemptId: row.id,
          operationId: row.operation_id,
          executionAttemptId: row.execution_attempt_id,
          resource: resourceByOp.get(row.operation_id) ?? null,
          workerId: row.worker_id,
          target: row.target,
          step: row.step,
          method: row.method,
          state: row.state,
          diagnosticCategory: classifyExternalAttempt(row.step, row.method),
          authorization: parseAuthorization(row.recovery),
          updatedAt: row.updated_at,
        })),
        pendingOperations: pendingOps.map((row) => ({
          operationId: row.id,
          resource: resourceByOp.get(row.id) ?? null,
          kind: row.kind,
          phase: row.phase,
          state: row.state,
          workerId: row.worker_id,
          leaseExpiresAt: row.lease_expires_at,
          lastErrorCode: row.last_error_code,
          updatedAt: row.updated_at,
        })),
        mailOutbox: {
          summary: {
            queued: mailRows.filter((row) => row.state === "queued").length,
            sending: mailRows.filter((row) => row.state === "sending").length,
            failed: mailRows.filter((row) => row.state === "failed").length,
            deliveryUncertain: mailRows.filter(
              (row) => row.delivery_uncertain === true,
            ).length,
          },
          attention: attentionMail,
        },
      };
    },
    async pendingOperationForResource(resource: string) {
      const admission = (
        await executor.read("operation_admissions", {
          where: eq(tables.operation_admissions.resource, resource),
          limit: 1,
        })
      )[0];
      if (!admission) return null;
      const op = (
        await executor.read("authority_operations", {
          where: eq(tables.authority_operations.id, admission.operation_id),
          limit: 1,
        })
      )[0];
      if (!op?.pending) return null;
      return {
        operationId: op.id,
        kind: op.kind,
        phase: op.phase,
        state: op.state,
        workerId: op.worker_id,
        leaseExpiresAt: op.lease_expires_at,
        lastErrorCode: op.last_error_code,
        updatedAt: op.updated_at,
      };
    },
    async accountCustodyDiagnostics(
      did: string,
      operatorRotationKeys: readonly string[],
    ) {
      const [accountRow, observations, custodyHistory, custodyOps, holdRows] =
        await executor.snapshot(() =>
          Promise.all([
            executor
              .read("accounts", {
                where: eq(tables.accounts.did, did),
                limit: 1,
              })
              .then((rows) => rows[0] ?? null),
            executor.read("custody_observations", {
              where: eq(tables.custody_observations.did, did),
              orderBy: [asc(tables.custody_observations.id)],
            }),
            executor.read("custody_history", {
              where: eq(tables.custody_history.did, did),
              orderBy: [
                desc(tables.custody_history.at),
                desc(tables.custody_history.id),
              ],
            }),
            executor.read("custody_operations", {
              where: eq(tables.custody_operations.did, did),
              orderBy: [asc(tables.custody_operations.cid)],
            }),
            executor.read("account_departure_holds", {
              where: eq(tables.account_departure_holds.did, did),
            }),
          ]),
        );
      const operatorSet = new Set(operatorRotationKeys.filter(Boolean));
      const observed = resolveObservedRotationKeys(observations);
      const latestRotationKeys =
        observed.keys ??
        resolveCustodyOpRotationKeys(custodyOps, custodyHistory);
      const userRecoveryKeys = latestRotationKeys
        ? latestRotationKeys.filter((key) => !operatorSet.has(key))
        : null;
      const hasUserRecoveryKey =
        userRecoveryKeys === null ? null : userRecoveryKeys.length > 0;
      const departureHoldActive =
        accountRow !== null &&
        holdRows.some(
          (hold) => hold.hosting_generation === accountRow.hosting_generation,
        );
      return {
        account: accountRow
          ? {
              did: accountRow.did,
              handle: accountRow.handle,
              status: accountRow.status,
              pdsId: accountRow.pds_id,
              takedownApplied: accountRow.takedown_ref !== null,
              takedownSyncPending: accountRow.takedown_sync_pending === true,
              departureHoldActive,
            }
          : null,
        independentRecovery: {
          hasUserRecoveryKey,
          rotationKeyCount: latestRotationKeys
            ? latestRotationKeys.length
            : null,
          userRecoveryKeyCount: userRecoveryKeys
            ? userRecoveryKeys.length
            : null,
          observedAt: observed.observedAt,
          reason: independentRecoveryReason(hasUserRecoveryKey),
          note: "Whole-authority outages do not become independent user recovery merely because replicas or operator offline keys exist.",
        },
      };
    },
    async close() {
      closing = true;
      await (closePromise ??= (async () => {
        await Promise.all([probeFlight, bootstrapProbeFlight]);
        // Authority transactions queued at the gate before close() still run;
        // the pool must stay open for them. New ones are refused at entry.
        if (gate.held)
          await new Promise<void>((resolve) => gate.idle.push(resolve));
        await closeDriver();
      })());
    },
  };
}
export type AuthorityDatabase = Awaited<ReturnType<typeof openDatabase>>;

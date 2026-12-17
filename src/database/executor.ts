import type { Column, SQL } from "drizzle-orm";
import type { OperationClaim } from "./operation-ownership.port.js";
import type * as SQLiteSchema from "./schema/sqlite.js";
import type * as PostgreSQLSchema from "./schema/postgresql.js";

export type TableName = keyof typeof SQLiteSchema;
export type StoredRow<K extends TableName> =
  (typeof SQLiteSchema)[K]["$inferSelect"];
export type NewRow<K extends TableName> =
  (typeof SQLiteSchema)[K]["$inferInsert"];
export interface SelectOptions {
  where?: SQL | undefined;
  orderBy?: SQL[] | undefined;
  limit?: number | undefined;
}
/** Internal schema-backed Drizzle operations. Features use focused database ports. */
export interface DatabaseExecutor {
  databaseTime(): Promise<number>;
  assertOperationFence(claim: OperationClaim): Promise<void>;
  withOperationFence<T>(
    claim: OperationClaim,
    operation: () => Promise<T>,
  ): Promise<T>;
  readonly backend: "sqlite" | "postgresql";
  readonly tables: typeof SQLiteSchema | typeof PostgreSQLSchema;
  read<K extends TableName>(
    table: K,
    options?: SelectOptions,
  ): Promise<StoredRow<K>[]>;
  /** Number of rows per value of `by`, a column of `table`, among the rows
   * `where` selects, from one grouped query. Keys are decoded as `read`
   * decodes that column. A value with no row has no entry. */
  countBy<K extends TableName>(
    table: K,
    by: Column,
    where?: SQL,
  ): Promise<Map<unknown, number>>;
  /** Inserts one row, or several rows in one statement. An array must not be
   * empty, and its statement must stay within the dialects' bind-parameter
   * limits (SQLite 32,766; PostgreSQL 65,535): the caller chunks. With
   * `ignoreConflict`, a row that conflicts is skipped and the others are
   * inserted. */
  insert<K extends TableName>(
    table: K,
    value: NewRow<K> | NewRow<K>[],
    options?: { ignoreConflict?: boolean },
  ): Promise<void>;
  update<K extends TableName>(
    table: K,
    value: Partial<{ [P in keyof NewRow<K>]: NewRow<K>[P] | SQL }>,
    where: SQL,
  ): Promise<number>;
  remove<K extends TableName>(table: K, where: SQL): Promise<number>;
  transact<T>(operation: () => Promise<T>): Promise<T>;
  /** Runs reads in one consistent view without the authority lock, so writers
   * are not blocked by it: PostgreSQL REPEATABLE READ READ ONLY, SQLite a
   * deferred transaction. Inside a transaction or snapshot it runs inline, in
   * that view. `transact` and every write inside it reject with
   * `ReadOnlyTransaction`. */
  snapshot<T>(operation: () => Promise<T>): Promise<T>;
  /** Initialization, database locks and explicitly reviewed dialect expressions. */
  execute(
    query: SQL,
    mode?: "all" | "run",
  ): Promise<{ rows: unknown[]; changes: number }>;
}
export type Execute = (
  query: SQL,
  mode: "all" | "run",
) => Promise<{ rows: unknown[]; changes: number }>;

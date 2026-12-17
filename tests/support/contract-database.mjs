import pg from "pg";

/** Environment variable carrying the migrated template database's name. */
export const templateVariable = "CONTRACT_DATABASE_TEMPLATE";

/** Bounds how long the contract harness waits for any one administrative connection. */
export const adminConnectionTimeoutMs = 30_000;
/** Bounds each administrative statement, including `DROP DATABASE`. */
export const adminQueryTimeoutMs = 60_000;

/**
 * Points `adminUrl` at `database` in the same cluster.
 *
 * The search path is explicit so that `current_schema()` is `public`, and so
 * that tests deriving a second connection can append to `options`.
 */
export function contractDatabaseUrl(adminUrl, database) {
  const url = new URL(adminUrl);
  url.pathname = `/${encodeURIComponent(database)}`;
  url.searchParams.set("options", "-c search_path=public");
  return String(url);
}

/** An administrative connection pool with bounded waits. */
export function adminPool(adminUrl) {
  return new pg.Pool({
    connectionString: adminUrl,
    connectionTimeoutMillis: adminConnectionTimeoutMs,
    query_timeout: adminQueryTimeoutMs,
  });
}

export const createDatabase = (admin, name, template) =>
  admin.query(
    template
      ? `CREATE DATABASE ${pg.escapeIdentifier(name)} TEMPLATE ${pg.escapeIdentifier(template)}`
      : `CREATE DATABASE ${pg.escapeIdentifier(name)}`,
  );

export const dropDatabase = (admin, name) =>
  admin.query(
    `DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)} WITH (FORCE)`,
  );

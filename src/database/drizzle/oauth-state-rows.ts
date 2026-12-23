import { and, eq, lt, or, sql, type SQL } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";
import { deserialize, serialize } from "../serialization.js";

// These rows hold strings a client chose, such as `state`, and PostgreSQL refuses
// to read some of them as jsonb (\u0000, lone surrogates). They are therefore
// matched as stored text. Quotes inside a stored string are escaped, so
// `"name":` only ever matches a real key.
function textPosition(db: DatabaseExecutor, text: string): SQL {
  const { value } = db.tables.key_value_state;
  return db.backend === "sqlite"
    ? sql`instr(${value}, ${text})`
    : sql`strpos(${value}, ${text})`;
}

/** The stored authorization request that carries `code`. */
export async function findRequestByCode(db: DatabaseExecutor, code: string) {
  const table = db.tables.key_value_state;
  const codeField = `"code":${serialize(code)}`;
  const rows = await db.read("key_value_state", {
    where: and(
      eq(table.namespace, "oauth:requests"),
      sql`${textPosition(db, codeField)} > 0`,
    ),
  });
  return rows
    .map((row) => ({
      key: row.key,
      value: deserialize(row.value) as { code?: unknown },
    }))
    .find(({ value }) => value.code === code);
}

const MINUTE = 60_000;
// The stock PDS keeps an expired request this long. It also covers clock
// differences between nodes.
const GRACE_MS = 10 * MINUTE;
// How long a sign-in a browser opened can still return its user to the app.
const RETURN_MS = 24 * 60 * MINUTE;
const BATCH = 500;
const MAX_BATCHES = 20;

/** Removes expired requests, replay records and sign-in flows. Every node runs it:
 * each batch is one authority transaction, so no row is renewed under it. */
export function createOAuthExpiry(
  db: DatabaseExecutor,
  shouldStop: () => boolean = () => false,
) {
  const table = db.tables.key_value_state;
  // A stored Date is a fixed-width UTC ISO string, so it sorts as text.
  const storedDate = (field: string) => {
    const marker = `"${field}":{"$date":"`;
    const at = textPosition(db, marker);
    return sql`(CASE WHEN ${at} > 0 THEN substr(${table.value}, ${at} + ${sql.raw(String(marker.length))}, 24) END)`;
  };
  // A replay record is only the time it lapses. The namespace test is nested so
  // no other row is ever read as JSON.
  const lapsesAt =
    db.backend === "sqlite"
      ? sql`(CASE WHEN ${table.namespace} = 'oauth:replay' THEN json_extract(${table.value}, '$') END)`
      : sql`(CASE WHEN ${table.namespace} = 'oauth:replay' THEN (CASE WHEN jsonb_typeof(${table.value}::jsonb) = 'number' THEN ${table.value}::numeric END) END)`;
  const unopened = sql`${textPosition(db, '"deviceId":"')} = 0 AND ${textPosition(db, '"entryDevice":"')} = 0`;
  const expired = (now: number): [namespace: string, where: SQL][] => {
    const before = (age: number) => new Date(now - age).toISOString();
    const expiresAt = storedDate("expiresAt");
    return [
      [
        "oauth:requests",
        or(
          lt(expiresAt, before(RETURN_MS)),
          and(lt(expiresAt, before(GRACE_MS)), unopened),
        )!,
      ],
      ["oauth:replay", lt(lapsesAt, now - GRACE_MS)],
      ["auth-flows", lt(storedDate("createdAt"), before(RETURN_MS))],
    ];
  };
  const removeBatch = (namespace: string, where: SQL) =>
    db.transact(() =>
      db.remove(
        "key_value_state",
        and(
          eq(table.namespace, namespace),
          sql`${table.key} IN (SELECT ${table.key} FROM ${table} WHERE ${eq(table.namespace, namespace)} AND (${where}) LIMIT ${BATCH})`,
        )!,
      ),
    );
  return async () => {
    for (const [namespace, where] of expired(Date.now()))
      for (let batch = 0; batch < MAX_BATCHES && !shouldStop(); batch++)
        if ((await removeBatch(namespace, where)) < BATCH) break;
  };
}

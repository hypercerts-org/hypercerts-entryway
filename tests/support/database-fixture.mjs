import { after } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { openDatabase } from "../../dist/src/database/connection.js";
import {
  adminPool,
  contractDatabaseUrl,
  createDatabase,
  dropDatabase,
  templateVariable,
} from "./contract-database.mjs";

const backend = process.env.CONTRACT_DATABASE_BACKEND ?? "sqlite";
const adminUrl = process.env.CONTRACT_DATABASE_URL;
// Set by run-database-contracts.mjs: a database already migrated through
// openDatabase, cloned for each test database instead of migrating it again.
const template = process.env[templateVariable];
// Fixture key -> Promise of its PostgreSQL location, so that two handles
// opened for one `path` always share a database, even when requested together.
const locations = new Map();
let admin;

const createSchema = async () => {
  const schema = `contract_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${pg.escapeIdentifier(schema)}`);
  const url = new URL(adminUrl);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return { schema, url: String(url) };
};

// Clones carry the template's name as a prefix, so the runner can drop every
// clone of its run, including one whose creation was not acknowledged.
const cloneTemplate = async () => {
  const database = `${template}_${randomBytes(8).toString("hex")}`;
  await createDatabase(admin, database, template);
  return { database, url: contractDatabaseUrl(adminUrl, database) };
};

/**
 * Where `path` lives: a private database cloned from the migrated template, or
 * a private schema of the admin database that `openDatabase` migrates itself.
 *
 * Tests that exercise fresh initialization or upgrade pass `{ fresh: true }` to
 * take the schema path. Without a template, every test takes it. The first
 * request for a `path` decides its kind.
 */
export async function testDatabaseConfiguration(
  path = ":memory:",
  { fresh = false } = {},
) {
  if (backend === "sqlite") return { backend, path };
  if (backend !== "postgresql" || !adminUrl)
    throw Error("MissingContractDatabase");
  admin ??= adminPool(adminUrl);
  const key = path === ":memory:" ? randomUUID() : path;
  let location = locations.get(key);
  if (!location) {
    location = (template && !fresh ? cloneTemplate : createSchema)();
    locations.set(key, location);
    location.catch(() => locations.delete(key));
  }
  return { backend, url: (await location).url };
}
export async function openTestDatabase(path = ":memory:", options = {}) {
  return openDatabase(await testDatabaseConfiguration(path, options));
}
after(async () => {
  if (!admin) return;
  try {
    const settled = await Promise.allSettled(
      [...locations.values()].map(async (location) => {
        const { schema, database } = await location;
        if (database) await dropDatabase(admin, database);
        else
          await admin.query(
            `DROP SCHEMA ${pg.escapeIdentifier(schema)} CASCADE`,
          );
      }),
    );
    const failed = settled.filter((outcome) => outcome.status === "rejected");
    if (failed.length)
      throw new AggregateError(
        failed.map((outcome) => outcome.reason),
        "Contract database cleanup failed",
      );
  } finally {
    await admin.end();
  }
});

export {
  query,
  failureTrigger,
  removeFailureTrigger,
  hasFailure,
  verifiedUser,
  browserSession,
} from "./database-inspection.mjs";

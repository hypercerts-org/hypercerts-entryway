import { databaseFiles } from "./database-domains.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { candidateIdentity } from "./candidate-identity.mjs";
import {
  adminPool,
  contractDatabaseUrl,
  createDatabase,
  dropDatabase,
  templateVariable,
} from "./contract-database.mjs";
const backend = process.env.CONTRACT_DATABASE_BACKEND;
if (!["sqlite", "postgresql"].includes(backend))
  throw new Error("SelectContractBackend");
const directory = process.env.DATABASE_REPORT_DIR ?? "/app/artifacts";
mkdirSync(directory, { recursive: true });
const domain = process.env.DATABASE_DOMAIN || undefined;
const files = databaseFiles(domain);
const reportName = `database-${domain ?? "all"}-${backend}`;
const concurrency = process.env.DATABASE_CONTRACT_CONCURRENCY;
if (concurrency !== undefined && !/^[1-9]\d*$/.test(concurrency))
  throw new Error("InvalidDatabaseContractConcurrency");
// A test that exceeds this fails instead of holding the run until the CI job
// or the operator gives up. The slowest contract takes seconds.
const testTimeout = process.env.DATABASE_CONTRACT_TEST_TIMEOUT_MS ?? "180000";
if (!/^[1-9]\d*$/.test(testTimeout))
  throw new Error("InvalidDatabaseContractTestTimeout");
const args = [
  "--test",
  ...(concurrency ? [`--test-concurrency=${concurrency}`] : []),
  `--test-timeout=${testTimeout}`,
  "--test-reporter=spec",
  "--test-reporter-destination=stdout",
  "--test-reporter=junit",
  `--test-reporter-destination=${directory}/${reportName}-junit.xml`,
  ...files,
];
const identity = candidateIdentity();

// PostgreSQL contracts clone one migrated database per test database rather
// than migrating each one (docs/testing.md, "PostgreSQL contract databases").
const adminUrl = process.env.CONTRACT_DATABASE_URL;
let admin;
let templateName;
const environment = { ...process.env };
delete environment[templateVariable];
const signalExit = (name) => (name === "SIGINT" ? 130 : 143);
const writeReceipt = (exit, signal, setupError) =>
  writeFileSync(
    `${directory}/${reportName}.json`,
    JSON.stringify(
      {
        backend,
        domain: domain ?? "all",
        exit,
        signal,
        ...(setupError ? { setupError } : {}),
        command: [process.execPath, ...args],
        contracts: files,
        ...(domain
          ? {}
          : {
              independentRaceConnections:
                exit === 0 ? (backend === "postgresql" ? 2 : 1) : null,
            }),
        identity,
      },
      null,
      2,
    ),
  );
/** Drops the template and every clone of this run; reports what failed. */
async function dropRunDatabases() {
  const { rows } = await admin.query(
    "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
    [`${templateName}_`],
  );
  if (rows.length)
    console.error(`Dropping ${rows.length} leftover contract database(s)`);
  for (const { datname } of rows) await dropDatabase(admin, datname);
  await dropDatabase(admin, templateName);
}

// Registered before the template exists. During setup a signal abandons the
// setup and drops what it created; a second signal exits at once. While the
// tests run, a signal goes to the test process.
let child;
let interrupted;
const setup = Promise.withResolvers();
setup.promise.catch(() => {});
for (const name of ["SIGINT", "SIGTERM"])
  process.on(name, () => {
    if (interrupted && !child) process.exit(signalExit(name));
    interrupted ??= name;
    if (child) child.kill(name);
    else setup.reject(new Error(`Interrupted by ${name}`));
  });
if (backend === "postgresql" && adminUrl) {
  // Production code migrates the template, so clones carry the exact schema
  // identity and migration history that `openDatabase` verifies. Its pool has
  // no deadline of its own, so the setup shares the per-test limit.
  const { openDatabase } =
    await import("../../dist/src/database/connection.js");
  admin = adminPool(adminUrl);
  templateName = `contract_template_${randomBytes(8).toString("hex")}`;
  const deadline = setTimeout(
    () => setup.reject(new Error(`Template setup exceeded ${testTimeout} ms`)),
    Number(testTimeout),
  );
  // The admin statement limit bounds the creation, so a setup that gives up
  // can wait for it before dropping; otherwise a late CREATE would survive.
  const creating = createDatabase(admin, templateName);
  try {
    await Promise.race([creating, setup.promise]);
    const migrated = await Promise.race([
      openDatabase({
        backend,
        url: contractDatabaseUrl(adminUrl, templateName),
      }),
      setup.promise,
    ]);
    await migrated.close();
  } catch (error) {
    // FORCE ends a migration session still running, so the drop is bounded
    // by the admin statement limit. A setup left running is abandoned.
    await creating.catch(() => {});
    await dropDatabase(admin, templateName).catch(() => {});
    await admin.end().catch(() => {});
    console.error(`Contract template setup failed: ${error.message}`);
    const exit = interrupted ? signalExit(interrupted) : 1;
    writeReceipt(exit, interrupted ?? null, error.message);
    process.exit(exit);
  } finally {
    clearTimeout(deadline);
  }
  environment[templateVariable] = templateName;
}

child = spawn(process.execPath, args, {
  stdio: "inherit",
  env: environment,
});
const [status, signal] = await once(child, "exit");
let cleanupFailed = false;
if (admin) {
  try {
    await dropRunDatabases();
  } catch (error) {
    cleanupFailed = true;
    console.error(`Contract databases were not dropped: ${error}`);
  } finally {
    await admin.end();
  }
}
let exit = (status ?? 1) || Number(cleanupFailed);
if (interrupted) exit = signalExit(interrupted);
writeReceipt(exit, signal);
process.exit(exit);

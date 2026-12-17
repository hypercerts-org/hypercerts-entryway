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
// Registered before the template exists, so an interrupt during its creation
// still reaches the cleanup below instead of leaving the template behind. A
// second signal before the tests start exits at once, in case setup hangs.
let child;
let interrupted;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    if (interrupted && !child)
      process.exit(128 + (signal === "SIGINT" ? 2 : 15));
    interrupted ??= signal;
    child?.kill(signal);
  });
if (backend === "postgresql" && adminUrl) {
  // Production code migrates the template, so clones carry the exact schema
  // identity and migration history that `openDatabase` verifies.
  const { openDatabase } =
    await import("../../dist/src/database/connection.js");
  admin = adminPool(adminUrl);
  templateName = `contract_template_${randomBytes(8).toString("hex")}`;
  try {
    await createDatabase(admin, templateName);
    const migrated = await openDatabase({
      backend,
      url: contractDatabaseUrl(adminUrl, templateName),
    });
    await migrated.close();
    if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
  } catch (error) {
    await dropDatabase(admin, templateName).catch(() => {});
    await admin.end();
    throw error;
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
    await dropDatabase(admin, templateName);
  } catch (error) {
    cleanupFailed = true;
    console.error(`Contract template database was not dropped: ${error}`);
  } finally {
    await admin.end();
  }
}
const exit = interrupted
  ? 128 + (interrupted === "SIGINT" ? 2 : 15)
  : (status ?? 1) || (cleanupFailed ? 1 : 0);
writeFileSync(
  `${directory}/${reportName}.json`,
  JSON.stringify(
    {
      backend,
      domain: domain ?? "all",
      exit,
      signal,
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
process.exit(exit);

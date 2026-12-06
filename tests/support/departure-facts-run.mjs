// In-container entry of the departure-facts legs and the restore observation
// (plan 013a §4.4-4.5): `node departure-facts-run.mjs <A|B|X> <bundle>
// <receipts>` runs one leg group against the restored project, and `observe
// <bundle>` reads each account's stage and heads for the restore gate. Started
// by the host slots through Compose in the test image. The bundle is read-only
// for a leg (a spare re-restore must find it unchanged). Output is fixed tokens
// and fixed codes: no credential, password, token, path or response body.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  groupCells,
  NOT_PROBED,
  renderReceipt,
} from "./helpers/departure-facts.mjs";
import {
  createRealClock,
  createTransport,
} from "./departure-facts-transport.mjs";
import {
  createMailboxReader,
  observeAccounts,
} from "./departure-facts-departure.mjs";
import { runLeg } from "./departure-facts-legs.mjs";
import { renderAround } from "./departure-facts-merge.mjs";

const LEGS = ["A", "B", "X"];

class BundleError extends Error {}

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error("shape");
    return value;
  } catch {
    // Fixed: a parser message quotes the first characters of the file.
    throw new BundleError();
  }
}

function loadBundle(bundleDir) {
  const sidecar = readJson(join(bundleDir, "sidecar.json"));
  if (sidecar.version !== 1 || typeof sidecar.accounts !== "object")
    throw new BundleError();
  const summary = readJson(join(bundleDir, "build-summary.json"));
  // Leg X treats anything but "failed" as a departure that worked, so a summary
  // that says neither is refused here, not run as a success.
  if (!["ok", "failed"].includes(summary.departure)) throw new BundleError();
  return {
    sidecar,
    facts: readJson(join(bundleDir, "facts.json")),
    preDeparture: readJson(join(bundleDir, "pre-departure.json")),
    summary,
  };
}

export async function main(argv, deps = {}) {
  const {
    env = process.env,
    fetchImpl = globalThis.fetch,
    clock = createRealClock(),
    stdout = (line) => console.log(line),
    stderr = (line) => console.error(line),
  } = deps;
  const [verb, bundleDir, receiptsDir] = argv;
  const usage =
    verb === "observe"
      ? Boolean(bundleDir)
      : LEGS.includes(verb) && bundleDir && receiptsDir;
  if (!usage) {
    stderr("code=DEPARTURE_FACTS_USAGE");
    return 2;
  }
  let transport;
  try {
    const access = JSON.parse(
      readFileSync(String(env.INCOMING_ACCESS_PATH), "utf8"),
    );
    transport = createTransport({
      fetchImpl,
      access,
      clock,
      phase: "restored",
    });
  } catch {
    stderr("code=DEPARTURE_FACTS_ACCESS");
    return 2;
  }
  let bundle;
  try {
    bundle = loadBundle(bundleDir);
  } catch {
    stderr("code=DEPARTURE_FACTS_BUNDLE");
    return 2;
  }
  const readPlcToken = deps.readPlcToken ?? createMailboxReader({ transport });

  if (verb === "observe") {
    try {
      const accounts = Object.fromEntries(
        Object.entries(bundle.sidecar.accounts).map(([key, value]) => [
          key,
          { did: value.did },
        ]),
      );
      const facts = await observeAccounts({ transport, accounts, log: stdout });
      writeFileSync(join(bundleDir, "observed.json"), JSON.stringify(facts), {
        mode: 0o600,
      });
      stdout("departure-facts observe=written");
      return 0;
    } catch {
      stderr("code=DEPARTURE_FACTS_OBSERVE");
      return 1;
    }
  }

  // After a failed departure only leg X runs (its control cells). The cells of
  // A and B are written as not-probed rows here, with no request sent, so the
  // merge still covers the matrix exactly once (plan 013a §4.2).
  const groups =
    verb === "X" && bundle.summary.departure === "failed"
      ? ["X", "A", "B"]
      : [verb];
  let failed = false;
  for (const group of groups) {
    let result;
    try {
      result = await runLeg({
        group,
        bundle,
        transport,
        clock,
        readPlcToken,
        log: stdout,
      });
    } catch {
      stderr("code=DEPARTURE_FACTS_LEG");
      return 1;
    }
    writeGroupOutputs(group, result, receiptsDir, stdout);
    failed ||= result.failed;
  }
  return failed ? 1 : 0;
}

function writeGroupOutputs(verb, result, receiptsDir, stdout) {
  const notProbed = result.rows.filter(
    (row) => row.outcome === NOT_PROBED,
  ).length;
  writeFileSync(
    join(receiptsDir, `rows-${verb}.json`),
    JSON.stringify(
      { group: verb, rows: result.rows, around: result.around },
      null,
      2,
    ),
  );
  const receipt = renderReceipt(result.rows, { matrix: groupCells(verb) });
  writeFileSync(
    join(receiptsDir, `receipt-${verb}.md`),
    verb === "B"
      ? `${receipt}\n## Around-probe reads of B\n\n${renderAround(result.around)}\n`
      : receipt,
  );
  stdout(
    `departure-facts leg=${verb} status=${result.failed ? "failed" : "passed"} rows=${result.rows.length} not-probed=${notProbed}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      // Fixed code only: an error message or stack could carry a path or a
      // response fragment.
      console.error("code=DEPARTURE_FACTS_RUN");
      process.exit(1);
    },
  );

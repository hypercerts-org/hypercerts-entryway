// Merges the per-group rows of the departure-facts run into the receipt
// (plan 013a §4.6): the matrix is covered exactly once or nothing is written.
// Fixed tokens only; the credential classes and scopes come from the step
// module, the banked notes from the build.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  GROUPS,
  PROBE_MATRIX,
  mergeGroupReceipts,
  renderReceipt,
} from "./helpers/departure-facts.mjs";
import {
  MIGRATION_SCOPE,
  O_PLUS_SCOPE,
  renderDifferences,
  renderStepTable,
} from "./helpers/departure-facts-steps.mjs";

const CID_TOKEN = /^baf[a-z2-7]{20,120}$/;
const REV_TOKEN = /^[2-7a-z]{13}$/;

const cellOf = (value, test) =>
  value === null || value === undefined
    ? "-"
    : test(value)
      ? String(value)
      : "invalid";
const status = (value) => cellOf(value, Number.isInteger);
const counter = (value) => cellOf(value, Number.isSafeInteger);

/** The before and after reads around B's store-writing probes, as a table. */
export function renderAround(around) {
  const header = [
    "cell",
    "phase",
    "commit status",
    "commit cid",
    "rev",
    "missing-blobs status",
    "missing blobs",
    "account-status status",
    "indexed records",
    "expected blobs",
    "imported blobs",
  ];
  const rows = around.map((entry) => [
    entry.cell === "baseline" ? "baseline" : entry.cell.replaceAll("|", "/"),
    entry.phase === "before" || entry.phase === "after"
      ? entry.phase
      : "invalid",
    status(entry.commit?.status),
    cellOf(entry.commit?.cid, (v) => CID_TOKEN.test(v)),
    cellOf(entry.commit?.rev, (v) => REV_TOKEN.test(v)),
    status(entry.missingBlobs?.status),
    counter(entry.missingBlobs?.count),
    status(entry.accountStatus?.status),
    counter(entry.accountStatus?.indexedRecords),
    counter(entry.accountStatus?.expectedBlobs),
    counter(entry.accountStatus?.importedBlobs),
  ]);
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

function readGroup(receiptsDir, group) {
  const path = join(receiptsDir, `rows-${group}.json`);
  if (!existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value?.group === group && Array.isArray(value.rows)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

function renderClasses(notes) {
  const grants = notes?.grants ?? {};
  const pairs = (value) =>
    Object.entries(value ?? {})
      .map(([key, result]) => `${key}=${result}`)
      .join("; ") || "not recorded";
  return [
    "Credentials and the scope set of each OAuth class. The client is the driver's own loopback client (see the differences table); O is MOOver's `MIGRATION_SCOPE` exactly, O+ is a separate, wider grant.",
    "",
    "| class | credential | scope requested | granted, as fixed tokens |",
    "|---|---|---|---|",
    `| O | OAuth DPoP access (refresh grant) | \`${MIGRATION_SCOPE}\` | ${pairs(grants.O)} |`,
    `| O+ | OAuth DPoP access (separate grant) | \`${O_PLUS_SCOPE}\` | ${pairs(grants["O+"])} |`,
    "| L-old, L-fresh | Entryway legacy access JWT, five minutes | - | - |",
    "| R-old | its refresh JWT | - | - |",
    "| A | app-password session | - | - |",
    "| S | user service auth minted at pds3 per cell | - | - |",
  ].join("\n");
}

class ReceiptSealError extends Error {
  constructor() {
    super(
      "code=DEPARTURE_FACTS_RECEIPT_SEAL: the build rows differ from the seal",
    );
    this.name = "ReceiptSealError";
  }
}

// The spare's merge: the banked build rows it was handed must be the ones the
// capture sealed (decision 2026-12-06-b0-spare-head-rule §3.8).
function assertBuildRowsSealed(receiptsDir, sealPath) {
  let sealed;
  try {
    sealed = JSON.parse(readFileSync(sealPath, "utf8")).rowsBuild;
  } catch {
    throw new ReceiptSealError();
  }
  const rows = join(receiptsDir, "rows-build.json");
  const actual = existsSync(rows)
    ? `sha256:${createHash("sha256").update(readFileSync(rows)).digest("hex")}`
    : "absent";
  if (sealed !== actual) throw new ReceiptSealError();
}

/**
 * Reads `rows-build|A|B|X.json` from `receiptsDir`, checks the matrix is
 * covered exactly once and writes `receipt.md`. Throws `ReceiptMergeError`
 * (counts only) and writes nothing otherwise.
 */
export function mergeReceipts({ receiptsDir, sealPath }) {
  if (sealPath) assertBuildRowsSealed(receiptsDir, sealPath);
  const byGroup = {};
  const loaded = {};
  for (const group of GROUPS) {
    loaded[group] = readGroup(receiptsDir, group);
    if (loaded[group]) byGroup[group] = loaded[group].rows;
  }
  const rows = mergeGroupReceipts(byGroup);
  const notes = loaded.build?.notes ?? {};
  const text = [
    renderReceipt(rows, { matrix: PROBE_MATRIX }),
    "## Credential classes and scopes",
    "",
    renderClasses(notes),
    "",
    "## Build notes",
    "",
    `- departure: ${notes.departure ?? "not recorded"}`,
    `- F9 (c) the account's Space list is empty: ${notes.spacesEmpty ?? "not recorded"}`,
    "- the bundle identity and the restore gate result (image classes, same or rebuilt) are in `departure-facts-restore-gate.txt` next to this file",
    "",
    "## Steps traced to MOOver",
    "",
    renderStepTable(),
    "## Differences from the tool",
    "",
    renderDifferences(),
    "## Around-probe reads of B",
    "",
    "Before the first probe of each time point and after every probe, B's own credential read its latest commit, its missing blobs and its account status. A `before` entry stands for the preceding `after` entry inside a time point (the reads are not repeated back to back).",
    "",
    renderAround(loaded.B?.around ?? []),
    "",
  ].join("\n");
  writeFileSync(join(receiptsDir, "receipt.md"), text);
  return { rows, text };
}

class ReceiptPathError extends Error {
  constructor() {
    super("code=DEPARTURE_FACTS_RECEIPT_PATH");
    this.name = "ReceiptPathError";
  }
}

const REPOSITORY_ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const RECEIPTS_UNDER = join(REPOSITORY_ROOT, "tests/artifacts");
const SEAL_PATTERN = /^departure-facts-[A-Za-z0-9]+$/;

const isNormalAbsolute = (path) =>
  typeof path === "string" && isAbsolute(path) && resolve(path) === path;

// The command line takes only the paths the launcher builds: the receipts
// directory `<repository>/tests/artifacts/<project>[/spare]/receipts` and, for
// the spare, `<repository>/tests/.runtime/departure-facts-<suffix>/seal.json`.
// Anything else is refused before a file is read or written.
function launcherPaths(receiptsDir, sealPath) {
  const inArtifacts =
    isNormalAbsolute(receiptsDir) &&
    receiptsDir.startsWith(`${RECEIPTS_UNDER}/`) &&
    receiptsDir.endsWith("/receipts");
  const sealDirectory =
    sealPath === undefined || !isNormalAbsolute(sealPath)
      ? undefined
      : resolve(sealPath, "..");
  const sealAllowed =
    sealPath === undefined ||
    (sealDirectory !== undefined &&
      resolve(sealDirectory, "..") ===
        join(REPOSITORY_ROOT, "tests/.runtime") &&
      SEAL_PATTERN.test(sealDirectory.split("/").pop()) &&
      sealPath === join(sealDirectory, "seal.json"));
  if (!inArtifacts || !sealAllowed) throw new ReceiptPathError();
  return { receiptsDir, sealPath };
}

// `node departure-facts-merge.mjs <receipts-directory> [<seal.json>]`: the receipts
// phase of the runner; the spare passes the seal, which the banked build rows must
// match. A refusal prints the merge error (counts only) and exits non-zero.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { receiptsDir, sealPath } = launcherPaths(
      process.argv[2],
      process.argv[3],
    );
    const { rows } = mergeReceipts({ receiptsDir, sealPath });
    console.log(`departure-facts receipt=written rows=${rows.length}`);
  } catch (error) {
    console.error(
      error instanceof Error &&
        ["ReceiptMergeError", "ReceiptSealError", "ReceiptPathError"].includes(
          error.name,
        )
        ? error.message
        : "code=DEPARTURE_FACTS_RECEIPT",
    );
    process.exit(1);
  }
}

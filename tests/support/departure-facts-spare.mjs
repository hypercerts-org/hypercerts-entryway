// Admission and consumption of the harness-only spare (decision 2026-12-06-b0-
// spare-head-rule §3.4-3.5, §4): `node departure-facts-spare.mjs admit` runs the
// read-only checks that need no Docker, `record` writes spare.json exclusively.
// The checks that need Docker are `departure-facts-snapshot.mjs admit-spare`.
//
// Contributors: output is fixed codes only. The one list that may be printed is
// the offending tracked paths of a head-rule refusal. No manifest, sidecar or
// environment value is ever printed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireExecutable } from "./executable-path.mjs";
import {
  BundleManifestError,
  assertBundleManifest,
} from "./helpers/departure-facts.mjs";
import {
  SpareHeadError,
  checkSpareHead,
  confirmSpareHead,
  isRootCauseToken,
} from "./departure-facts-spare-head.mjs";

// Files only the build executes (decision §3.3): a repair needing one means the
// remedy is a rebuild, which the spare never is.
const BUILD_ONLY = new Set([
  "tests/browser/departure-facts.spec.mjs",
  "tests/support/departure-facts-build-run.mjs",
  "tests/playwright.config.mjs",
]);
const SEAL_KEYS = [
  "allocationHead",
  "buildSummary",
  "facts",
  "index",
  "manifest",
  "rowsBuild",
  "sidecar",
];

class Refusal extends Error {
  constructor(code, extra = []) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
}
const refuse = (code, extra) => {
  throw new Refusal(code, extra);
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const requireEnv = (name) => {
  const value = process.env[name];
  if (!value) refuse("ENVIRONMENT");
  return value;
};
const ownerManifest = requireEnv("DEPARTURE_FACTS_OWNER_MANIFEST");
const owner = dirname(ownerManifest);
const bundle = join(owner, "bundle");
const sha256 = (path) =>
  `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
const git = (...args) =>
  execFileSync(
    requireExecutable(process.env.ENTRYWAY_GIT_BIN),
    ["-C", root, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
function readJson(path, code) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return refuse(code);
  }
}
const present = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

function headInput() {
  const { worktreeHead } = readJson(ownerManifest, "NOT_HELD");
  return {
    allocationHead: worktreeHead,
    suppliedHead: process.env.DEPARTURE_FACTS_SPARE_HEAD ?? "",
  };
}

function admitHead() {
  try {
    return checkSpareHead(git, headInput());
  } catch (error) {
    if (!(error instanceof SpareHeadError)) throw error;
    const buildOnly = error.paths.filter((path) => BUILD_ONLY.has(path));
    if (buildOnly.length > 0) refuse("SPARE_REBUILD_NEEDED", error.paths);
    return refuse("SPARE_HEAD_RULE", [`reason=${error.code}`, ...error.paths]);
  }
}

function admit() {
  // Already used comes first: it must hold before anything else is looked at.
  if (present(join(owner, "spare.json"))) refuse("SPARE_ALREADY_USED");
  if (!present(ownerManifest) || !present(bundle)) refuse("SPARE_NOT_HELD");
  const seal = join(owner, "seal.json");
  const manifestPath = join(bundle, "manifest.json");
  if (!present(seal) || !present(manifestPath))
    refuse("SPARE_CAPTURE_INCOMPLETE");
  const sealed = readJson(seal, "SPARE_CAPTURE_INCOMPLETE");
  if (Object.keys(sealed).sort().join() !== SEAL_KEYS.join())
    refuse("SPARE_CAPTURE_INCOMPLETE");
  const manifest = readJson(manifestPath, "SPARE_CAPTURE_INCOMPLETE");
  try {
    assertBundleManifest(manifest);
  } catch (error) {
    if (error instanceof BundleManifestError)
      refuse("SPARE_CAPTURE_INCOMPLETE");
    throw error;
  }
  // Same bundle: every seal digest, then every archive digest.
  const rows = join(
    requireEnv("ACCEPTANCE_REPORT_DIR"),
    "receipts",
    "rows-build.json",
  );
  const summary = join(bundle, "build-summary.json");
  const actual = {
    allocationHead: readJson(ownerManifest, "SPARE_NOT_HELD").worktreeHead,
    manifest: present(manifestPath) ? sha256(manifestPath) : "absent",
    index: present(join(bundle, "index.json"))
      ? sha256(join(bundle, "index.json"))
      : "absent",
    sidecar: present(join(bundle, "sidecar.json"))
      ? sha256(join(bundle, "sidecar.json"))
      : "absent",
    facts: present(join(bundle, "facts.json"))
      ? sha256(join(bundle, "facts.json"))
      : "absent",
    buildSummary: present(summary) ? sha256(summary) : "absent",
    rowsBuild: present(rows) ? sha256(rows) : "absent",
  };
  for (const key of SEAL_KEYS)
    if (sealed[key] !== actual[key]) refuse("SPARE_NOT_SAME_BUNDLE");
  for (const volume of manifest.volumes) {
    if (volume.name === "host-state" || volume.name === "host-compose-yaml")
      continue;
    const archive = join(bundle, "archives", `volume-${volume.name}.tar`);
    if (!present(archive) || sha256(archive) !== volume.digest)
      refuse("SPARE_NOT_SAME_BUNDLE");
  }
  admitHead();
  if (!isRootCauseToken(process.env.DEPARTURE_FACTS_SPARE_ROOT_CAUSE))
    refuse("SPARE_ROOT_CAUSE");
  console.log("departure-facts spare-admission files=checked");
}

// Immediately before the first state-changing call: the head rule once more
// (GLM C5), then spare.json, once, private. Its existence consumes the spare.
function record() {
  const input = headInput();
  const admitted = admitHead();
  try {
    confirmSpareHead(git, input, admitted);
  } catch (error) {
    if (error instanceof SpareHeadError)
      refuse("SPARE_HEAD_RULE", [`reason=${error.code}`]);
    throw error;
  }
  try {
    writeFileSync(
      join(owner, "spare.json"),
      JSON.stringify(
        {
          admittedAt: new Date().toISOString(),
          allocationHead: input.allocationHead,
          changed: admitted.changed,
          rootCause: process.env.DEPARTURE_FACTS_SPARE_ROOT_CAUSE,
          sealDigest: sha256(join(owner, "seal.json")),
          spareHead: admitted.head,
        },
        null,
        2,
      ),
      { mode: 0o600, flag: "wx" },
    );
  } catch {
    refuse("SPARE_ALREADY_USED");
  }
  console.log("departure-facts spare=consumed");
}

try {
  const verb = process.argv[2];
  if (verb === "admit") admit();
  else if (verb === "record") record();
  else refuse("USAGE");
} catch (error) {
  const code = error instanceof Refusal ? error.code : "SPARE_INTERNAL";
  console.error(
    `code=DEPARTURE_FACTS_${code.startsWith("SPARE_") ? code : `SPARE_${code}`}`,
  );
  if (error instanceof Refusal)
    for (const line of error.extra) console.error(`  ${line}`);
  process.exit(1);
}

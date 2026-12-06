// Admission and consumption of the harness-only spare (decision 2026-12-06-b0-
// spare-head-rule §3.4-3.5, §4): `node departure-facts-spare.mjs admit` runs the
// read-only checks of restore mode that need no Docker, `admit-capture-late`
// those of capture mode (decision 2026-12-06-b0-capture-spare), and `record`
// writes spare.json exclusively.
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
  "preDeparture",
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

// --- capture mode (decision 2026-12-06-b0-capture-spare §3.3-3.4) ------------

const MAX_ANCHOR_AGE_MS = 24 * 60 * 60 * 1000;
// The restore gate tolerates a capture time up to a second ahead of this clock.
const MAX_CLOCK_SKEW_MS = 1000;
const ANCHOR_KEYS = [
  "allocationHead",
  "browserImage",
  "buildSummary",
  "containers",
  "facts",
  "helperImage",
  "hostCompose",
  "hostState",
  "networks",
  "preDeparture",
  "rowsBuild",
  "sidecar",
  "stoppedAt",
  "volumes",
];
const anchorPath = join(owner, "pre-capture.json");

// The anchor must be a private regular file of exactly the declared keys,
// written for this allocation head. Anything else is NO_ANCHOR.
function readAnchor() {
  let anchor;
  try {
    const info = lstatSync(anchorPath);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600)
      return refuse("SPARE_NO_ANCHOR");
    anchor = JSON.parse(readFileSync(anchorPath, "utf8"));
  } catch {
    return refuse("SPARE_NO_ANCHOR");
  }
  if (
    anchor === null ||
    typeof anchor !== "object" ||
    Object.keys(anchor).sort().join() !== ANCHOR_KEYS.join() ||
    anchor.allocationHead !==
      readJson(ownerManifest, "SPARE_NOT_HELD").worktreeHead ||
    typeof anchor.stoppedAt !== "string" ||
    !Array.isArray(anchor.containers)
  )
    return refuse("SPARE_NO_ANCHOR");
  return anchor;
}

// Files only: the checks that need Docker are `admit-spare` in the snapshot
// script. Runs first, so every refusal here precedes any Docker call.
function admitCaptureFiles() {
  if (!present(ownerManifest) || !present(bundle)) refuse("SPARE_NOT_HELD");
  if (present(join(owner, "seal.json"))) refuse("SPARE_CAPTURE_COMPLETE");
  readAnchor();
  if (
    present(join(owner, "restore-up.log")) ||
    present(join(bundle, "gate.json")) ||
    present(join(bundle, "observed.json"))
  )
    refuse("SPARE_PROJECT_TOUCHED");
  console.log("departure-facts spare-admission mode=capture files=checked");
}

function requireAnchorAge(anchor, at) {
  const stoppedAt = Date.parse(anchor.stoppedAt);
  const age = at - stoppedAt;
  if (!Number.isFinite(stoppedAt) || age < 0 || age > MAX_ANCHOR_AGE_MS)
    refuse("SPARE_CLOCK");
}

// After the Docker checks: build outputs, the clock, the head rule, the token.
function admitCaptureLate() {
  const anchor = readAnchor();
  const rows = join(
    requireEnv("ACCEPTANCE_REPORT_DIR"),
    "receipts",
    "rows-build.json",
  );
  const now = (path) => (present(path) ? sha256(path) : "absent");
  const actual = {
    sidecar: now(join(bundle, "sidecar.json")),
    facts: now(join(bundle, "facts.json")),
    buildSummary: now(join(bundle, "build-summary.json")),
    preDeparture: now(join(bundle, "pre-departure.json")),
    rowsBuild: now(rows),
  };
  for (const key of Object.keys(actual)) {
    const required = key !== "buildSummary";
    if (actual[key] !== anchor[key] || (required && anchor[key] === "absent"))
      refuse("SPARE_BUILD_OUTPUT");
  }
  requireAnchorAge(anchor, Date.now());
  admitHead();
  if (!isRootCauseToken(process.env.DEPARTURE_FACTS_SPARE_ROOT_CAUSE))
    refuse("SPARE_ROOT_CAUSE");
  console.log("departure-facts spare-admission mode=capture late=checked");
}

// Explicit and never inferred: unset is restore, anything else but the two
// names (including an empty value) is MODE.
function spareMode() {
  const value = process.env.DEPARTURE_FACTS_SPARE_MODE;
  if (value === undefined || value === "restore") return "restore";
  if (value === "capture") return "capture";
  return refuse("SPARE_MODE");
}

function admit() {
  // Already used comes first: it must hold before anything else is looked at.
  if (present(join(owner, "spare.json"))) refuse("SPARE_ALREADY_USED");
  if (spareMode() === "capture") return admitCaptureFiles();
  if (!present(ownerManifest) || !present(bundle)) refuse("SPARE_NOT_HELD");
  const seal = join(owner, "seal.json");
  const manifestPath = join(bundle, "manifest.json");
  if (!present(seal) || !present(manifestPath))
    refuse("SPARE_CAPTURE_INCOMPLETE");
  // The head guard requires a private regular seal at a descendant head, so
  // admission does too: a looser one would consume the spare for nothing.
  const sealInfo = lstatSync(seal);
  if (!sealInfo.isFile() || (sealInfo.mode & 0o777) !== 0o600)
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
    preDeparture: present(join(bundle, "pre-departure.json"))
      ? sha256(join(bundle, "pre-departure.json"))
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
  // The restore gate's 24-hour bound, evaluated before the spare is consumed
  // (triage R-3); the bound itself is unchanged.
  const capturedAge = Date.now() - Date.parse(manifest.capturedAt);
  if (
    !Number.isFinite(capturedAge) ||
    capturedAge < -MAX_CLOCK_SKEW_MS ||
    capturedAge > MAX_ANCHOR_AGE_MS
  )
    refuse("SPARE_CLOCK");
  admitHead();
  if (!isRootCauseToken(process.env.DEPARTURE_FACTS_SPARE_ROOT_CAUSE))
    refuse("SPARE_ROOT_CAUSE");
  console.log("departure-facts spare-admission files=checked");
}

// Immediately before the first state-changing call: the head rule once more
// (GLM C5), then spare.json, once, private. Its existence consumes the spare.
function record() {
  const mode = spareMode();
  const input = headInput();
  const admitted = admitHead();
  try {
    confirmSpareHead(git, input, admitted);
  } catch (error) {
    if (error instanceof SpareHeadError)
      refuse("SPARE_HEAD_RULE", [`reason=${error.code}`]);
    throw error;
  }
  // One timestamp: the age is checked against the moment recorded.
  const admittedAt = new Date();
  if (mode === "capture") requireAnchorAge(readAnchor(), admittedAt.getTime());
  try {
    writeFileSync(
      join(owner, "spare.json"),
      JSON.stringify(
        {
          admittedAt: admittedAt.toISOString(),
          allocationHead: input.allocationHead,
          changed: admitted.changed,
          mode,
          rootCause: process.env.DEPARTURE_FACTS_SPARE_ROOT_CAUSE,
          ...(mode === "capture"
            ? { preCaptureDigest: sha256(anchorPath) }
            : { sealDigest: sha256(join(owner, "seal.json")) }),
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
  else if (verb === "admit-capture-late") admitCaptureLate();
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

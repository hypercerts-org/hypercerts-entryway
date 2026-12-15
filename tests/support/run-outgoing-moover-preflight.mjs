import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectOutwardRuntime } from "./run-outgoing-moover.mjs";
import {
  assertLocalDepartureEnvironment,
  departureRunnerLifetimeSeconds,
  sha256,
} from "./outgoing-moover-gate.mjs";
import {
  controlPreflightFiles,
  evaluatePreflightReceipts,
  parsePreflightReceiptLine,
  preflightEnvelope,
  preflightFiles,
  preflightRunnerMarginMs,
  preflightSharedFiles,
  preflightTestTimeoutMs,
  preflightVariants,
  serializePreflightReceipt,
} from "./outgoing-moover-preflight.mjs";

// Separate no-move preflight launcher for the TECH-690 A0' runtime (main run,
// or the no-fallback control run with `--variant control`). It reuses the departure harness's exact inspector unchanged, binds
// every preflight runtime file to the reviewed HEAD bytes inside the
// inspected browser container, and dispatches only the fixed no-move
// Playwright config with a bounded envelope. It never consumes the departure
// envelope, never spends a departure guard and accepts no flags or arbitrary
// paths. After the run it judges the relayed receipts against the variant's
// pass pattern and prints the pattern's verdict token, or none.
//
// What each variant binds and dispatches. The control runtime is a different
// prepared project (its preparation fingerprint differs), so a variant is
// refused against the other's runtime by the fingerprint comparison.
const variantRuns = {
  main: {
    files: preflightFiles,
    config: "tests/outgoing-moover-preflight.playwright.config.mjs",
  },
  control: {
    files: controlPreflightFiles,
    config: "tests/outgoing-moover-control.playwright.config.mjs",
  },
};
assert.deepEqual(Object.keys(variantRuns), preflightVariants);

const root = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  });
const text = (command, args, options) =>
  run(command, args, options).toString().trim();
const docker = (...args) => text("docker", ["--context", "rootless", ...args]);

// Paths the departure inspector already byte-binds in the browser image: the
// launcher files of `inspect()` in run-outgoing-moover.mjs, mirrored here and
// pinned equal to that list by a native test. Anything the preflight imports
// beyond preflightFiles must appear here; an import outside both lists fails
// the closure check before any dispatch.
export const inspectorCoveredPaths = [
  "tests/outgoing-moover.playwright.config.mjs",
  "tests/browser/outgoing-moover-journey.spec.mjs",
  "tests/support/outgoing-moover-gate.mjs",
  "tests/support/run-outgoing-moover.mjs",
  "tests/support/helpers/outgoing-moover.mjs",
  "tests/support/helpers/outgoing-source.mjs",
  "tests/browser/support/account-navigation.mjs",
  "tests/support/helpers/browser-oauth.mjs",
  "tests/support/browser-trust.sh",
  "tests/support/helpers/incoming-journey.mjs",
  "tests/support/helpers/outward-sandbox.mjs",
  "tests/atmosphere/project-incoming-access.mjs",
  "tests/atmosphere/pds-release.mjs",
  "tests/atmosphere/pds-release.json",
  "tests/support/sandbox-hosts.mjs",
  "tests/support/helpers/mailpit.mjs",
  ...preflightSharedFiles,
  "package-lock.json",
];
export const coveredRuntimePaths = new Set([
  ...preflightFiles,
  ...controlPreflightFiles,
  ...inspectorCoveredPaths,
]);

function refused(reason) {
  assert.match(reason, /^[a-z]+$/);
  const error = new Error(`preflight refused: ${reason}`);
  error.reason = reason;
  throw error;
}

function readPrivatePreparation(sandbox) {
  // The preparation fingerprint is private: exactly mode 0600, owned by the
  // launcher's user and a regular file. It is opened once with O_NOFOLLOW
  // and both fstat'd and read from that same descriptor, so the checks and
  // the bytes always describe one opened file and a final symlink is never
  // followed. Written beside the owned checkout by the reviewed preparation
  // script.
  const path = join(
    dirname(sandbox),
    `${basename(sandbox)}-preparation`,
    "fingerprint.json",
  );
  const fd = openSync(
    path,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    assert.ok(
      stat.isFile() &&
        stat.uid === process.getuid() &&
        (stat.mode & 0o777) === 0o600,
    );
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function defaultRevisionFileBytes(revision, path) {
  return run("git", ["show", `${revision}:${path}`], { cwd: root });
}

function defaultContainerFileDigest(browserId, path) {
  return docker("exec", browserId, "sha256sum", `/app/${path}`).split(" ")[0];
}

// Fixed invocation: the exact no-move config, no extra Playwright flags, no
// second envelope, bounded output and a bounded wall clock.
function defaultDispatch(envelope, browserId, config) {
  return spawnSync(
    "docker",
    [
      "--context",
      "rootless",
      "exec",
      "-e",
      `OUTGOING_MOOVER_PREFLIGHT=${envelope}`,
      "-e",
      "TMPDIR=/dev/shm",
      browserId,
      "node",
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config",
      config,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: preflightTestTimeoutMs + preflightRunnerMarginMs,
    },
  );
}

function assertImportClosure(path, bytes) {
  const relative = /(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g;
  for (const match of bytes.matchAll(relative)) {
    const resolved = posix.normalize(posix.join(posix.dirname(path), match[1]));
    assert.ok(
      coveredRuntimePaths.has(resolved),
      `uncovered runtime import ${resolved} from ${path}`,
    );
  }
}

export function preflightDispatch(
  input,
  {
    inspect = inspectOutwardRuntime,
    readPreparation = readPrivatePreparation,
    revisionFileBytes = defaultRevisionFileBytes,
    containerFileDigest = defaultContainerFileDigest,
    dispatch = defaultDispatch,
  } = {},
) {
  // The dependency parameters are a test seam; production callers use the
  // defaults above and never inject anything.
  const inputKeys = Object.keys(input);
  assert.ok(inputKeys.includes("project") && inputKeys.includes("sandboxPath"));
  assert.ok(
    inputKeys.every((key) =>
      ["now", "project", "sandboxPath", "variant"].includes(key),
    ),
  );
  const { sandboxPath, project, now, variant = "main" } = input;
  assert.ok(Object.hasOwn(variantRuns, variant));
  const { files, config } = variantRuns[variant];
  try {
    assertLocalDepartureEnvironment();
  } catch {
    refused("environment");
  }
  let sandbox;
  try {
    sandbox = realpathSync(sandboxPath);
  } catch {
    refused("sandbox");
  }
  let inspected;
  try {
    inspected = inspect(sandbox, project, variant);
  } catch {
    // A runtime the exact inspector rejects stays rejected: BLOCKED, never
    // relaxed into a weaker preflight-specific inspection.
    refused("inspection");
  }
  const { snapshot, browser, access } = inspected;
  let prepared;
  try {
    prepared = readPreparation(sandbox);
  } catch {
    refused("fingerprint");
  }
  try {
    assert.deepEqual(prepared, snapshot);
  } catch {
    refused("fingerprint");
  }
  try {
    for (const path of [...files, ...preflightSharedFiles]) {
      const bytes = revisionFileBytes(snapshot.revision, path);
      const expected = sha256(Buffer.from(bytes));
      assert.equal(containerFileDigest(browser, path), expected);
      assertImportClosure(path, Buffer.from(bytes).toString());
    }
  } catch {
    refused("files");
  }
  const started = Date.parse(
    snapshot.containers.find(({ role }) => role === "browser").started,
  );
  const remaining =
    departureRunnerLifetimeSeconds * 1000 - ((now ?? Date.now()) - started);
  if (
    !Number.isFinite(remaining) ||
    remaining < preflightTestTimeoutMs + preflightRunnerMarginMs
  )
    refused("lifetime");
  let envelope;
  try {
    envelope = preflightEnvelope({
      access,
      browserId: browser,
      config: snapshot.config,
      candidateRevision: snapshot.revision,
    });
  } catch {
    refused("envelope");
  }
  const result = dispatch(envelope, browser, config);
  // Only parsed receipts are re-emitted, rebuilt from the enumerated fields
  // so runner stdout is never relayed verbatim.
  const receipts = [];
  for (const line of (result.stdout ?? "").split(/\r?\n/)) {
    const receipt = parsePreflightReceiptLine(line);
    if (receipt) {
      receipts.push(receipt);
      console.log(serializePreflightReceipt(receipt));
    }
  }
  const runnerExit = result.status ?? "unavailable";
  // A zero runner exit alone is never success: the terminal receipt set must
  // be complete and internally consistent, and the counts must satisfy every
  // rule of the main pass pattern. The pattern prints its own verdict token.
  const judgement = evaluatePreflightReceipts(receipts, {
    variant,
    runnerExit,
  });
  const receiptsComplete = judgement.complete === true;
  console.log(
    `outgoing-preflight receipt-set=${
      receiptsComplete ? "complete" : "incomplete"
    }`,
  );
  console.log(`outgoing-preflight runner-exit=${runnerExit}`);
  // The reason is built from enumerated stage, count and step names only.
  const verdict = judgement.verdict;
  console.log(
    verdict
      ? `outgoing-preflight verdict=${verdict}`
      : `outgoing-preflight verdict=none reason=${
          /^[a-z0-9:-]+$/.test(judgement.reason) ? judgement.reason : "review"
        }`,
  );
  return {
    status: "dispatched",
    runnerExit,
    receiptsComplete,
    verdict,
  };
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [path, project, ...extra] = process.argv.slice(2);
  try {
    // Exactly `PATH PROJECT` or `PATH PROJECT --variant control`.
    const control =
      extra.length === 2 && extra[0] === "--variant" && extra[1] === "control";
    assert.ok(path && project && (extra.length === 0 || control));
    const { runnerExit, receiptsComplete, verdict } = preflightDispatch({
      sandboxPath: path,
      project,
      variant: control ? "control" : "main",
    });
    if (runnerExit !== 0 || receiptsComplete !== true || !verdict)
      process.exitCode = 1;
  } catch (error) {
    const reason =
      typeof error?.reason === "string" && /^[a-z]+$/.test(error.reason)
        ? error.reason
        : "review";
    console.log(`outgoing-preflight dispatch=refused reason=${reason}`);
    process.exitCode = 1;
  }
}

// Exported for the native tests only: the private preparation fingerprint
// reader enforces mode 0600 and same-owner before any comparison.
export { readPrivatePreparation };

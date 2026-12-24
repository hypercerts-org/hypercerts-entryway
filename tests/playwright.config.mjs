import { defineConfig } from "@playwright/test";

const publicRun = process.env.PUBLIC_BROWSER_TESTS === "true";
// The incoming public journey needs an owned sandbox's access projection, so
// only `./tests/local.sh incoming-public-journey` (the blob-bearing shape) and
// `./tests/local.sh incoming-public-shapes` (all four shapes) select it.
const allShapes = process.env.INCOMING_PUBLIC_SHAPES === "1";
const incomingJourney =
  allShapes || process.env.INCOMING_PUBLIC_JOURNEY === "1";
const lateCutover = process.env.INCOMING_LATE_CUTOVER === "1";
const publicReturnRoundtrip = process.env.PUBLIC_RETURN_ROUNDTRIP === "1";
// The same journey on the two-node PostgreSQL profile, once per node order, is
// selected only by `./tests/local.sh incoming-two-node`. One-off evidence, not
// a CI gate.
const crossEntryManagedFirst = process.env.CROSS_ENTRY_MANAGED_FIRST === "1";
const crossEntryIncomingFirst = process.env.CROSS_ENTRY_INCOMING_FIRST === "1";
const twoNode = process.env.INCOMING_TWO_NODE === "1";
const lifecycleTwoNode = process.env.ACCOUNT_LIFECYCLE_TWO_NODE === "1";
// The staggered restart of both nodes under traffic is selected only by
// `./tests/local.sh rolling-restart-two-node` (CI job `rolling-restart`).
const rollingRestart = process.env.ROLLING_RESTART_TWO_NODE === "1";
// Concurrent placement on the two-node PostgreSQL profile is selected only by
// `./tests/local.sh registry-placement-two-node`. Local acceptance, not a CI gate.
const placementTwoNode = process.env.REGISTRY_PLACEMENT_TWO_NODE === "1";
// The goat journey is selected only by `./tests/local.sh incoming-goat-journey`.
const goatJourney = process.env.INCOMING_GOAT_JOURNEY === "1";
// The departure-facts build (TECH-690 B0) is selected only by
// `./tests/local.sh departure-facts`, which runs it in the browser image of its
// own project; the legs and the observation run in the test image, not here.
const departureFacts = process.env.DEPARTURE_FACTS === "1";
const accountBrowserSpecs = [
  "browser.spec.mjs",
  "account-console.spec.mjs",
  "account-confirm.spec.mjs",
  "account-console-multi-binding.spec.mjs",
  "migration-console.spec.mjs",
  "experience-browser.spec.mjs",
  "shared-email-lookups.spec.mjs",
];
const oauthBrowserSpecs = [
  "browser-oauth.spec.mjs",
  "oauth-lifecycle.spec.mjs",
  "account-chooser.spec.mjs",
  "account-chooser-layout.spec.mjs",
  "oauth-remembered-device.spec.mjs",
  "oauth-sign-in-hints.spec.mjs",
  "oauth-atmosphere-handoff.spec.mjs",
  "consent-map.spec.mjs",
  "hinted-code-limit.spec.mjs",
  "admin-console.spec.mjs",
];
const browserGroup = process.env.BROWSER_GROUP ?? "";
if (browserGroup && !["account", "oauth"].includes(browserGroup))
  throw new Error(`Unknown browser group: ${browserGroup}`);
const browserGroups = {
  account: accountBrowserSpecs,
  oauth: oauthBrowserSpecs,
};
const defaultMatch = browserGroups[browserGroup] ?? [
  ...oauthBrowserSpecs,
  ...accountBrowserSpecs,
];
// The PDS MOOver journey is selected only by `./tests/local.sh incoming-moover-journey`.
const mooverJourney = process.env.INCOMING_MOOVER_JOURNEY === "1";
// The incoming failure cases and the two halves of the restart case are
// selected only by `./tests/local.sh incoming-public-failures`, which runs each
// phase separately and restarts Entryway between the restart halves. Each
// phase writes its own reports.
const failures = process.env.INCOMING_PUBLIC_FAILURES === "1";
const failurePhase = process.env.INCOMING_FAILURES_PHASE ?? "cases";
if (
  failures &&
  !["cases", "before-restart", "after-restart"].includes(failurePhase)
)
  throw new Error("Unknown incoming failure phase");
// Node placement is selected only by `./tests/local.sh registry-placement`,
// which runs each phase separately and changes the hosts between them.
const placement = process.env.REGISTRY_PLACEMENT === "1";
const placementPhase = process.env.REGISTRY_PLACEMENT_PHASE ?? "";
if (
  placement &&
  !["accounts", "drained", "unhealthy", "recovered"].includes(placementPhase)
)
  throw new Error("Unknown registry placement phase");
// Host drain is selected only by `./tests/local.sh registry-drain` and
// `registry-drain-cancel`, which run each phase separately and drive the hosts
// between them.
const drain = process.env.REGISTRY_DRAIN === "1";
const drainPhase = process.env.REGISTRY_DRAIN_PHASE ?? "";
if (
  drain &&
  ![
    "accounts",
    "started",
    "moved",
    "guarded",
    "cancel-accounts",
    "drained",
    "second-accounts",
    "cancelled",
    "reenabled",
    "restarted",
  ].includes(drainPhase)
)
  throw new Error("Unknown registry drain phase");
// Staged-destination drain is selected only by `./tests/local.sh
// incoming-staged-drain`, which runs each phase on the pinned capability build.
const stagedDrain = process.env.REGISTRY_STAGED_DRAIN === "1";
const stagedDrainPhase = process.env.REGISTRY_STAGED_DRAIN_PHASE ?? "";
if (stagedDrain && !["setup", "draining", "recover"].includes(stagedDrainPhase))
  throw new Error("Unknown registry staged-drain phase");
// The mode-change gate is selected only by `./tests/local.sh
// registry-mode-change`, which runs each phase separately and changes pds1's
// mode and restarts services between them.
const modeChange = process.env.REGISTRY_MODE_CHANGE === "1";
const modeChangePhase = process.env.REGISTRY_MODE_CHANGE_PHASE ?? "";
// The staged-claim phases need the pinned capability build and run only from
// `./tests/local.sh incoming-mode-change` (MODE_CHANGE_LIVE=1).
const modeChangeLive = process.env.MODE_CHANGE_LIVE === "1";
if (
  modeChange &&
  ![
    "prepare",
    "finish-claimed",
    "after-staged",
    "after-stock",
    ...(modeChangeLive ? ["unclaimed", "staged-claim", "staged-finish"] : []),
  ].includes(modeChangePhase)
)
  throw new Error("Unknown registry mode-change phase");
// The credential-rotation gate is selected only by `./tests/local.sh
// registry-rotation`, which rotates secrets and restarts services between its
// phases.
const rotation = process.env.REGISTRY_ROTATION === "1";
const rotationPhase = process.env.REGISTRY_ROTATION_PHASE ?? "";
if (
  rotation &&
  !["seed", "after-outbound", "after-keyring"].includes(rotationPhase)
)
  throw new Error("Unknown registry rotation phase");
// Every preparation flow displays the one-time arrival code. Do not copy
// their DOM into failure reports.
if (
  crossEntryManagedFirst ||
  crossEntryIncomingFirst ||
  lateCutover ||
  publicReturnRoundtrip ||
  incomingJourney ||
  twoNode ||
  goatJourney ||
  mooverJourney ||
  failures ||
  rollingRestart ||
  placement ||
  drain ||
  stagedDrain ||
  modeChange ||
  departureFacts
)
  process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
const selected = [
  [
    process.env.TRANSFER_HISTORY === "1",
    "transfer-history",
    "transfer-history.spec.mjs",
  ],
  [
    rotation,
    `registry-rotation-${rotationPhase}`,
    "registry-rotation.spec.mjs",
  ],
  [
    modeChange,
    `registry-mode-change-${modeChangePhase}`,
    "registry-mode-change.spec.mjs",
  ],
  [
    placement,
    `registry-placement-${placementPhase}`,
    "registry-placement.spec.mjs",
  ],
  [lateCutover, "incoming-late-cutover", "incoming-late-cutover.spec.mjs"],
  [
    publicReturnRoundtrip,
    "public-return-roundtrip",
    "public-return-roundtrip.spec.mjs",
  ],
  [
    failures,
    failurePhase === "cases"
      ? "incoming-public-failures"
      : `incoming-public-failures-${failurePhase}`,
    failurePhase === "cases"
      ? [
          "incoming-public-failures.spec.mjs",
          "incoming-public-identity.spec.mjs",
        ]
      : "incoming-public-restart.spec.mjs",
  ],
  [
    mooverJourney,
    "incoming-moover-journey",
    "incoming-moover-journey.spec.mjs",
  ],
  [goatJourney, "incoming-goat-journey", "incoming-goat-journey.spec.mjs"],
  [
    placementTwoNode,
    "registry-placement-two-node",
    "registry-placement-two-node.spec.mjs",
  ],
  [
    lifecycleTwoNode,
    "account-lifecycle-two-node",
    "account-lifecycle-two-node.spec.mjs",
  ],
  [
    rollingRestart,
    "rolling-restart-two-node",
    "rolling-restart-two-node.spec.mjs",
  ],
  [
    crossEntryManagedFirst,
    "cross-entry-managed-first",
    "cross-entry-managed-first.spec.mjs",
  ],
  [
    crossEntryIncomingFirst,
    "cross-entry-incoming-first",
    "cross-entry-incoming-first.spec.mjs",
  ],
  [twoNode, "incoming-two-node", "incoming-public-journey.spec.mjs"],
  [
    incomingJourney,
    allShapes ? "incoming-public-shapes" : "incoming-public-journey",
    "incoming-public-journey.spec.mjs",
  ],
  [publicRun, "public-browser", "public-browser.spec.mjs"],
  [drain, `registry-drain-${drainPhase}`, "registry-drain.spec.mjs"],
  [
    stagedDrain,
    `registry-staged-drain-${stagedDrainPhase}`,
    "registry-staged-drain.spec.mjs",
  ],
  // Last: every explicit selector above wins, so one suite runs at a time.
  [departureFacts, "departure-facts", "departure-facts.spec.mjs"],
].find(([active]) => active);
const artifactPrefix = selected?.[1] ?? "browser";
const transferPhase = process.env.TRANSFER_HISTORY_PHASE;
if (
  artifactPrefix === "transfer-history" &&
  !["before", "after"].includes(transferPhase)
)
  throw new Error("Unknown transfer history phase");
const artifactDir =
  artifactPrefix === "transfer-history" ||
  artifactPrefix === "incoming-public-journey"
    ? "/app/artifacts"
    : "artifacts";
const reportPrefix =
  artifactPrefix === "transfer-history"
    ? `${artifactPrefix}-${transferPhase}`
    : artifactPrefix;
if (artifactPrefix === "transfer-history")
  process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
// Projects belong to the selection that won, never to another one.
const selectedProjects = {
  "incoming-late-cutover": ["entryway", "destination"].map((submitAt) => ({
    name: `cutover-at-${submitAt}`,
    metadata: { submitAt },
  })),
  "incoming-two-node": [
    ["entryway", "entryway-replica"],
    ["entryway-replica", "entryway"],
  ].map((nodes) => ({ name: `${nodes[0]}-first`, metadata: { nodes } })),
  "incoming-public-shapes": [
    "empty",
    "blob-free",
    "blob-bearing",
    "multi-collection",
  ].map((shape) => ({ name: shape, metadata: { shape } })),
};
const defaultWorkers = selected
  ? 1
  : Number(process.env.PLAYWRIGHT_WORKERS || 1);
function timeoutForSuite(prefix) {
  if (prefix === "departure-facts") return 1_800_000;
  if (prefix === "public-return-roundtrip") return 180_000;
  if (
    process.env.INCOMING_BEFORE_SIGNED_SUBMIT === "1" ||
    process.env.INCOMING_AFTER_SIGNED_PUBLICATION === "1"
  )
    return 420_000;
  return 90_000;
}

export default defineConfig({
  testDir: "./browser",
  testMatch: selected?.[2] ?? defaultMatch,
  // Projects follow the winning selection, not every flag that happens to be set.
  projects: selectedProjects[artifactPrefix],
  fullyParallel: false,
  workers: defaultWorkers,
  retries: 0,
  timeout: timeoutForSuite(artifactPrefix),
  expect: { timeout: 20_000 },
  reporter: [
    ["list"],
    ["json", { outputFile: `${artifactDir}/${reportPrefix}-results.json` }],
    [
      "html",
      { outputFolder: `${artifactDir}/${reportPrefix}-report`, open: "never" },
    ],
  ],
  outputDir: `${artifactDir}/${reportPrefix}-output`,
  use: {
    browserName: "chromium",
    ignoreHTTPSErrors: false,
    screenshot: "off",
    trace: "off",
    headless: true,
  },
});

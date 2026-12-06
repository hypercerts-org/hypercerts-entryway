// Build and observe slots of the departure-facts group (plan 013a §4.2 and
// §4.4, unit B0-U2b):
//   build   <bundle>  runs the browser suite selected by DEPARTURE_FACTS=1 in the
//                     browser image: seven sign-ups, seeding, the build cells, the
//                     departures of A and B. It writes <bundle>/facts.json and
//                     <bundle>/sidecar.json and the banked rows into the report
//                     directory's receipts folder.
//   observe <bundle>  reads each account's stage and heads from the restored
//                     project in the test image and writes <bundle>/observed.json.
// Contract the launcher's runner consumes, unchanged from the stub slot.
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  AllocationError,
  CONTAINER_ACCESS,
  CONTAINER_BUNDLE,
  CONTAINER_RECEIPTS,
  accessMount,
  composeRunArgv,
  readAllocation,
  runDocker,
} from "./departure-facts-compose.mjs";

const [verb, bundle] = process.argv.slice(2);
if (!["build", "observe"].includes(verb) || !bundle || !isAbsolute(bundle)) {
  console.error("code=DEPARTURE_FACTS_USAGE");
  process.exit(2);
}
let allocation;
let argv;
let receipts;
try {
  allocation = readAllocation();
  receipts = join(allocation.report, "receipts");
  const access = accessMount(allocation);
  if (verb === "build") {
    mkdirSync(receipts, { recursive: true });
    argv = composeRunArgv(allocation, {
      service: "browser",
      command: [
        "npx",
        "--no-install",
        "playwright",
        "test",
        "--config",
        "tests/playwright.config.mjs",
      ],
      volumes: [
        `${bundle}:${CONTAINER_BUNDLE}`,
        `${receipts}:${CONTAINER_RECEIPTS}`,
        access,
      ],
      environment: [
        "DEPARTURE_FACTS=1",
        `DEPARTURE_FACTS_BUNDLE=${CONTAINER_BUNDLE}`,
        `DEPARTURE_FACTS_RECEIPTS=${CONTAINER_RECEIPTS}`,
        `INCOMING_ACCESS_PATH=${CONTAINER_ACCESS}`,
      ],
    });
  } else {
    argv = composeRunArgv(allocation, {
      service: "test",
      command: [
        "node",
        "tests/support/departure-facts-run.mjs",
        "observe",
        CONTAINER_BUNDLE,
      ],
      volumes: [`${bundle}:${CONTAINER_BUNDLE}`, access],
      environment: [`INCOMING_ACCESS_PATH=${CONTAINER_ACCESS}`],
    });
  }
} catch (error) {
  console.error(
    error instanceof AllocationError
      ? error.message
      : "code=DEPARTURE_FACTS_ALLOCATION",
  );
  process.exit(2);
}
const status = await runDocker(argv);
if (status !== 0) process.exit(status);
if (verb === "build") {
  const outputs = [
    join(bundle, "facts.json"),
    join(bundle, "sidecar.json"),
    join(receipts, "rows-build.json"),
  ];
  if (!outputs.every((path) => existsSync(path))) {
    console.error("code=DEPARTURE_FACTS_BUILD_OUTPUT");
    process.exit(1);
  }
  // The container wrote the sidecar; the host makes sure only its owner can read it.
  chmodSync(join(bundle, "sidecar.json"), 0o600);
  // A failed departure still leaves the bundle (build-summary.json marks it);
  // the runner reads the mark and carries on to leg X.
  console.log("departure-facts build-slot=written");
} else if (!existsSync(join(bundle, "observed.json"))) {
  console.error("code=DEPARTURE_FACTS_OBSERVE");
  process.exit(1);
} else {
  console.log("departure-facts observe-slot=written");
}

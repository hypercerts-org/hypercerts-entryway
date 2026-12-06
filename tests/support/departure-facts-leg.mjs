// Leg slot of the departure-facts group (plan 013a §4.5, unit B0-U2b): `node
// departure-facts-leg.mjs <A|B|X> <bundle> <receipts>`. The runner starts one of
// these per leg, each in its own process group, after the restore gate. The leg
// itself runs in the test image (tests/support/departure-facts-run.mjs): the
// bundle is mounted read-only, the receipts directory writable. The exit status
// is the leg's; SIGTERM stops it.
import { isAbsolute } from "node:path";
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

const [group, bundle, receipts] = process.argv.slice(2);
if (
  !["A", "B", "X"].includes(group) ||
  ![bundle, receipts].every((path) => path && isAbsolute(path))
) {
  console.error("code=DEPARTURE_FACTS_USAGE");
  process.exit(2);
}
let argv;
try {
  const allocation = readAllocation();
  argv = composeRunArgv(allocation, {
    service: "test",
    command: [
      "node",
      "tests/support/departure-facts-run.mjs",
      group,
      CONTAINER_BUNDLE,
      CONTAINER_RECEIPTS,
    ],
    volumes: [
      `${bundle}:${CONTAINER_BUNDLE}:ro`,
      `${receipts}:${CONTAINER_RECEIPTS}`,
      accessMount(allocation),
    ],
    environment: [`INCOMING_ACCESS_PATH=${CONTAINER_ACCESS}`],
  });
} catch (error) {
  console.error(
    error instanceof AllocationError
      ? error.message
      : "code=DEPARTURE_FACTS_ALLOCATION",
  );
  process.exit(2);
}
process.exit(await runDocker(argv));

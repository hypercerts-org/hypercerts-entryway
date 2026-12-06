// Test stub of the departure-facts leg slot (plan 013a §4.5), used only by the
// launcher's lifecycle tests (DEPARTURE_FACTS_SLOT_STUB=1; the runner picks this
// directory then). The real slot is tests/support/departure-facts-leg.mjs.
//
// Contract the launcher's runner consumes: `node departure-facts-leg.mjs
// <A|B|X> <bundle> <receipts-directory>`, one process per leg in its own
// process group, started together after the restore gate; a non-zero exit marks
// the leg failed without stopping the others; SIGTERM must stop the leg.
// The stub refuses to run unless DEPARTURE_FACTS_SLOT_STUB=1. Its test knobs
// (fail, hang, mark directory) exist only so the launcher's lifecycle tests can
// observe the runner's behaviour.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.env.DEPARTURE_FACTS_SLOT_STUB !== "1") {
  console.error("departure-facts leg slot is a test stub");
  process.exit(3);
}
const group = process.argv[2];
if (!["A", "B", "X"].includes(group)) process.exit(2);
const marks = process.env.DEPARTURE_FACTS_STUB_MARK_DIR;
const mark = (name) =>
  marks && writeFileSync(join(marks, `${name}-${group}`), "");
process.on("SIGTERM", () => {
  mark("terminated");
  process.exit(143);
});
mark("started");
console.log(`departure-facts leg-slot stub group=${group}`);
if (process.env.DEPARTURE_FACTS_STUB_LEG_HANG === "1") {
  setInterval(() => {}, 1000);
} else if (
  (process.env.DEPARTURE_FACTS_STUB_LEG_FAIL ?? "").split(",").includes(group)
) {
  process.exit(1);
} else {
  setTimeout(
    () => {
      mark("done");
      process.exit(0);
    },
    group === "X" ? 1400 : 700,
  );
}

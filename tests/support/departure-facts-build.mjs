// Build slot of the departure-facts group (plan 013a §4.2). STUB: unit B0-U2b
// replaces this file with the real build (browser sign-ups, seeding, the
// departures of A and B) and the `observe` read-back.
//
// Contract the launcher's runner consumes, unchanged by the replacement:
//   build   <bundle>  writes <bundle>/facts.json = { accountStages, dids }
//                     (fixed tokens only, as bundleManifestViolations accepts)
//                     and <bundle>/sidecar.json (mode 0600; the only place
//                     passwords, app passwords and OAuth session handles live).
//   observe <bundle>  writes <bundle>/observed.json with the same shape, read
//                     from the restored sandbox, for the restore gate.
// The stub refuses to run unless DEPARTURE_FACTS_SLOT_STUB=1, so a live run
// cannot pass on invented facts.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACCOUNTS, ACCOUNT_STAGES } from "./helpers/departure-facts.mjs";

if (process.env.DEPARTURE_FACTS_SLOT_STUB !== "1") {
  console.error("departure-facts build slot is a stub (B0-U2b)");
  process.exit(3);
}
const [verb, bundle] = process.argv.slice(2);
const fixedFacts = (drift) => ({
  accountStages: Object.fromEntries(
    ACCOUNTS.map((account) => [account, ACCOUNT_STAGES[account].stage]),
  ),
  dids: Object.fromEntries(
    ACCOUNTS.map((account, index) => [
      account,
      {
        plcHeadCid:
          drift && account === "A"
            ? "bafyreibbbbbbbbbbbbbbbbbbbbbbbb"
            : "bafyreiaaaaaaaaaaaaaaaaaaaaaaaa",
        repoCid: "bafyreiccccccccccccccccccccccc",
        repoRev: `222222222222${String.fromCharCode(97 + index)}`,
      },
    ]),
  ),
});
if (verb === "build") {
  writeFileSync(join(bundle, "facts.json"), JSON.stringify(fixedFacts(false)), {
    mode: 0o600,
  });
  const sidecar = join(bundle, "sidecar.json");
  writeFileSync(
    sidecar,
    process.env.DEPARTURE_FACTS_STUB_SIDECAR_RAW ??
      JSON.stringify({
        accounts: { A: { password: process.env.DEPARTURE_FACTS_STUB_SIDECAR } },
      }),
    { mode: 0o600 },
  );
  chmodSync(
    sidecar,
    parseInt(process.env.DEPARTURE_FACTS_STUB_SIDECAR_MODE ?? "600", 8),
  );
  console.log("departure-facts build-slot stub=written");
} else if (verb === "observe") {
  writeFileSync(
    join(bundle, "observed.json"),
    JSON.stringify(
      fixedFacts(process.env.DEPARTURE_FACTS_STUB_OBSERVE_DRIFT === "1"),
    ),
    { mode: 0o600 },
  );
  console.log("departure-facts observe-slot stub=written");
} else {
  process.exit(2);
}

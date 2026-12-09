// Test stub of the departure-facts build slot (plan 013a §4.2), used only by
// the launcher's lifecycle tests (DEPARTURE_FACTS_SLOT_STUB=1; the runner picks
// this directory then). The real slot is tests/support/departure-facts-build.mjs.
//
// Contract the launcher's runner consumes from either slot:
//   build   <bundle>  writes <bundle>/facts.json = { accountStages, dids }
//                     (fixed tokens only, as bundleManifestViolations accepts)
//                     and <bundle>/sidecar.json (mode 0600; the only place
//                     passwords, app passwords and OAuth session handles live),
//                     <bundle>/pre-departure.json (public key tokens only; the
//                     seal and the spare's anchor cover it, as the real slot's)
//                     and <ACCEPTANCE_REPORT_DIR>/receipts/rows-build.json,
//                     the banked build rows the capture's seal covers.
//   observe <bundle>  writes <bundle>/observed.json with the same shape, read
//                     from the restored sandbox, for the restore gate.
// The stub refuses to run unless DEPARTURE_FACTS_SLOT_STUB=1, so a live run
// cannot pass on invented facts.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACCOUNTS, ACCOUNT_STAGES } from "../helpers/departure-facts.mjs";

if (process.env.DEPARTURE_FACTS_SLOT_STUB !== "1") {
  console.error("departure-facts build slot is a test stub");
  process.exit(3);
}
const [verb, bundle] = process.argv.slice(2);
const departureFailed = process.env.DEPARTURE_FACTS_STUB_DEPARTURE === "failed";
const fixedFacts = (drift) => ({
  accountStages: Object.fromEntries(
    ACCOUNTS.map((account) => [
      account,
      departureFailed && ["A", "B"].includes(account)
        ? "destination-prepared"
        : ACCOUNT_STAGES[account].stage,
    ]),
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
        repoRev: `222222222222${String.fromCodePoint(97 + index)}`,
      },
    ]),
  ),
});
if (verb === "build") {
  writeFileSync(join(bundle, "facts.json"), JSON.stringify(fixedFacts(false)), {
    mode: 0o600,
  });
  const receipts = join(process.env.ACCEPTANCE_REPORT_DIR, "receipts");
  mkdirSync(receipts, { recursive: true });
  writeFileSync(join(receipts, "rows-build.json"), '{"rows":[]}', {
    mode: 0o600,
  });
  writeFileSync(
    join(bundle, "pre-departure.json"),
    JSON.stringify({ A: { signingKey: "did:key:zA" }, B: {} }),
    { mode: 0o600 },
  );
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
    Number.parseInt(process.env.DEPARTURE_FACTS_STUB_SIDECAR_MODE ?? "600", 8),
  );
  if (departureFailed)
    writeFileSync(
      join(bundle, "build-summary.json"),
      JSON.stringify({ departed: [], departure: "failed" }, null, 2),
      { mode: 0o600 },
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

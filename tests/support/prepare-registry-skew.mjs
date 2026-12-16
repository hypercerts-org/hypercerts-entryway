import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

// Writes the skewed inputs for the registry-skew gate beside the shared ones.
// Every path is a literal so the wiring test can pin the exact file sets.
const targets = JSON.parse(
  await readFile("/config/bootstrap-registry-targets.json", "utf8"),
);
const pdsConfig = JSON.parse(
  await readFile("/config/outbound-pds1.json", "utf8"),
);
const contacts = JSON.parse(
  await readFile("/config/bootstrap-health-contacts.json", "utf8"),
);
const origin = new URL(pdsConfig.pds.find((item) => item.id === "pds1").url)
  .origin;
const [address] = targets[origin];

await writeFile(
  "/config/skew-registry-targets-added.json",
  JSON.stringify({ ...targets, "https://pds-added.example.test": [address] }),
  { mode: 0o600 },
);
await writeFile(
  "/config/skew-registry-targets-changed.json",
  JSON.stringify({ ...targets, [origin]: [address, "127.0.0.2"] }),
  { mode: 0o600 },
);
await writeFile(
  "/config/skew-health-contacts-changed.json",
  JSON.stringify({
    ...contacts,
    fleet: `fleet-${randomBytes(8).toString("hex")}@example.test`,
  }),
  { mode: 0o600 },
);
console.log("registry-skew-inputs=written");

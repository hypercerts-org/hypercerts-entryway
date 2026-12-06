// Sandbox registry verifier inputs. Runs in the configure service with
// REGISTRY_TEST_GATEWAY_IP and records the dial addresses Entryway uses for
// registry transport and health sampling: every sandbox PDS origin maps to the
// sandbox HTTPS gateway address. Idempotent; prints registry-targets=unchanged
// and exits 0 when the recorded file already matches.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";

const address = process.env.REGISTRY_TEST_GATEWAY_IP;
if (!address || !isIP(address)) throw new Error("InvalidSandboxGateway");
const hosts = JSON.parse(await readFile("/fixture/hosts.json", "utf8"));
if (!Array.isArray(hosts) || hosts.length === 0)
  throw new Error("MissingSandboxHosts");
const targets = {};
for (const host of hosts) {
  const url = new URL(host.url);
  if (
    url.protocol !== "https:" ||
    url.origin !== host.url ||
    url.pathname !== "/"
  )
    throw new Error("InvalidSandboxHostUrl");
  targets[url.origin] = [address];
}
const path = "/config/registry-targets.json";
const existing = existsSync(path)
  ? JSON.stringify(JSON.parse(await readFile(path, "utf8")))
  : undefined;
if (existing === JSON.stringify(targets)) {
  console.log("registry-targets=unchanged");
} else {
  await writeFile(path, JSON.stringify(targets), { mode: 0o600 });
  console.log("registry-targets=updated");
}
if (!existsSync("/config/health-contacts.json"))
  await writeFile(
    "/config/health-contacts.json",
    JSON.stringify({
      fleet: `fleet-${randomBytes(8).toString("hex")}@example.test`,
      hosts: {},
    }),
    { mode: 0o600 },
  );

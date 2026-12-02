import { readFile } from "node:fs/promises";

// Fixture-only sandbox configuration for test and browser containers. The
// Entryway service configuration stops naming the sandbox PDSs; the configure
// service writes the same hosts to the fixture volume instead (read-only in
// test and browser containers, never mounted in entryway or a PDS container).
// readSandboxConfig(): Entryway public config merged with { pds: [...] } from
// REGISTRY_FIXTURE_HOSTS (default /fixture/hosts.json). Fixture use only.
export async function readSandboxConfig() {
  const config = JSON.parse(
    await readFile(
      process.env.SERVICE_CONFIG_PATH ?? "/config/config.json",
      "utf8",
    ),
  );
  const hosts = JSON.parse(
    await readFile(
      process.env.REGISTRY_FIXTURE_HOSTS ?? "/fixture/hosts.json",
      "utf8",
    ),
  );
  return { ...config, pds: hosts };
}

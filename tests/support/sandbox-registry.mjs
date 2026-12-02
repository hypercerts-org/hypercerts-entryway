// Registry access for sandbox harness code: probes and specs that open the
// live Entryway authority database, and live harnesses that compose product
// code over a private database. Runs in the entryway, test and browser
// containers; all three mount the Entryway config volume at /config (keyring
// and dial targets) and the sandbox CA at /ca.
//
// Transitional: the stack maps ENTRYWAY_SANDBOX_AUTHORITY=registry to
// AUTHORITY_MODE=registry-bootstrap in those containers. The registry-only
// commit removes the static branches and the mode argument.
import { openDatabase } from "../../dist/src/database/connection.js";
import { bootstrapPdsRegistryKeyring } from "../../dist/src/database/pds-registry-bootstrap.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsPlacement } from "../../dist/src/database/drizzle/pds-placement.js";
import { loadPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";
import { checkPdsOutbound } from "../../dist/src/pds/registry-check.mjs";
import { probePdsHealth } from "../../dist/src/pds/registry-health.mjs";
import { pdsPublicTrust } from "../../dist/src/features/pds-registry/trust.mjs";
import { seedRegistry } from "./registry-fixture.mjs";

export function sandboxAuthorityMode() {
  return process.env.AUTHORITY_MODE || "static";
}

export const sandboxUsesRegistry = () =>
  sandboxAuthorityMode() === "registry-bootstrap";

/** Open an authority database with the mode the sandbox Entryway records. */
export function openSandboxDatabase(configuration) {
  return openDatabase(configuration, sandboxAuthorityMode());
}

/** Registry stores over `db` with the keyring and dial verifier the sandbox
 * Entryway uses. `config` is the Entryway service configuration (public
 * trust). Returns {} for a static sandbox. */
export async function sandboxRegistry(db, config) {
  if (!sandboxUsesRegistry()) return {};
  const { keyring } = await bootstrapPdsRegistryKeyring(
    db,
    process.env.PDS_REGISTRY_KEYRING_FILE ?? "/config/registry-keyring.json",
  );
  const registryVerifier = await loadPdsRegistryVerifier(
    process.env.PDS_REGISTRY_TARGETS_FILE ?? "/config/registry-targets.json",
    process.env.PDS_REGISTRY_CA_FILE ?? "/ca/root.crt",
  );
  const trust = () => pdsPublicTrust(config);
  const policyFor = (revision) => registryVerifier.policyFor(revision);
  return {
    keyring,
    registryVerifier,
    registry: createPdsRegistry(db, keyring, trust),
    placement: createPdsPlacement(db, trust, policyFor, keyring),
  };
}

/** Associated, enabled hosts of the live authority in configured order, as
 * { id, did, url, internalUrl, revision, adminPassword }. A static sandbox
 * returns `config.pds`. */
export async function sandboxPlacementHosts(db, config) {
  const { registry, placement } = await sandboxRegistry(db, config);
  if (!registry) return config.pds;
  const hosts = [];
  for (const host of await registry.listHosts()) {
    if (
      host.association !== "associated" ||
      host.lifecycle !== "enabled" ||
      !host.activeRevision
    )
      continue;
    const resolved = await placement.resolveMigration(
      host.hostId,
      host.activeRevision,
    );
    if (resolved) hosts.push({ ...resolved, revision: host.activeRevision });
  }
  return hosts;
}

/** Enroll the sandbox hosts into a private registry-bootstrap database for a
 * live harness composing product code outside the Entryway container. The
 * outbound stock check and health samples are real observations of the live
 * hosts through the sandbox verifier; the sandbox keyring encrypts the stored
 * credentials, so a later process reopening the database can decrypt them.
 * `config` is readSandboxConfig() (fixture hosts). Returns sandboxRegistry(). */
export async function enrollPrivateRegistry(db, config) {
  const inputs = await sandboxRegistry(db, config);
  if (!inputs.registry)
    throw new Error("Private registry enrollment needs a registry sandbox");
  const { keyring, registryVerifier } = inputs;
  await seedRegistry(
    db,
    config.pds.map((host, index) => ({
      id: host.id,
      did: host.did,
      url: host.url,
      // Registry transport is HTTPS-only; the sandbox reaches every host
      // through the TLS gateway at its public origin.
      internalUrl: host.url,
      order: index + 1,
      adminPassword: host.adminPassword,
    })),
    {
      trust: pdsPublicTrust(config),
      verifier: registryVerifier,
      keyring,
      outboundCheck: (revision, password) =>
        checkPdsOutbound(revision, config.issuer, password, registryVerifier),
      healthProbe: (revision) =>
        probePdsHealth(revision, registryVerifier, 3_000),
    },
  );
  return inputs;
}

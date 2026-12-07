import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const unitContracts = new Set([
  "authority-restore.test.mjs",
  "external-workflow.test.mjs",
  "incoming-arrival-storage.test.mjs",
  "staged-arrival.test.mjs",
  "incoming-arrival-admission.test.mjs",
  "incoming-arrival-composition.test.mjs",
  "incoming-handoff.test.mjs",
  "incoming-credentials.test.mjs",
  "incoming-activation.test.mjs",
  "custody-history.test.mjs",
  "plc-policy.test.mjs",
  "plc-signing.test.mjs",
  "oauth-stores.test.mjs",
  "oauth-authorization-redirect.test.mjs",
  "database-boundary.test.mjs",
  "lifecycle.test.mjs",
  "profile-evidence.test.mjs",
  "operation-ownership.test.mjs",
  "external-operation-ownership.test.mjs",
  "repository-verification.test.mjs",
  "mail-ownership.test.mjs",
  "shared-authentication.test.mjs",
  "synthetic-client.test.mjs",
  "service-auth.test.mjs",
  "legacy.test.mjs",
  "account-access.test.mjs",
  "account-console.test.mjs",
  "account-security.test.mjs",
  "account-completion.test.mjs",
  "reconciliation-admission.test.mjs",
  "entryway-extras.test.mjs",
  "plc-rejection.test.mjs",
  "kem-signed-moves.test.mjs",
  "migration.test.mjs",
  "xrpc-security.test.mjs",
  "pds-release.test.mjs",
  "pds-release-drift.test.mjs",
  "pds-stage.test.mjs",
  "pds-version-mentions.test.mjs",
  "dependency-graph.test.mjs",
  "generate-secrets.test.mjs",
]);

/** One discovery path for local commands and managed JUnit runs. */
export function discoverContracts(root = resolve("."), { unit = false } = {}) {
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".test.mjs"))
        files.push(relative(root, path));
    }
  };
  walk(join(root, "src"));
  for (const entry of readdirSync(join(root, "tests/contracts"), {
    withFileTypes: true,
  })) {
    if (
      entry.isFile() &&
      entry.name.endsWith(".test.mjs") &&
      (!unit || unitContracts.has(entry.name))
    ) {
      files.push(join("tests/contracts", entry.name));
    }
  }
  return files.sort();
}

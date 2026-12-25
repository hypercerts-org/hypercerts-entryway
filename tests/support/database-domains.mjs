import { pathToFileURL } from "node:url";

// This inventory owns the database contract suite, including co-located tests.
export const databaseDomains = {
  identity: [
    "custody-history",
    "plc-policy",
    "plc-signing",
    "plc-rejection",
    "account-access",
    "account-directory",
    "account-schema",
    "account-departure-storage",
    "account-departure-cutoff",
    "account-departure",
    "account-departure-verifier",
    "account-security",
    "account-completion",
    "own-domain-handles",
    "spaces-kem-publish",
  ],
  operations: [
    "reconciliation-admission",
    "operation-ownership",
    "external-operation-ownership",
    "dependency-fault-matrix",
    "mail-ownership",
    "shared-authentication",
    "schedule-deletion",
    "admin-delete-account",
    "admin-account-actions",
    "admin-key-gateway",
    "admin-read-proxy",
    "admin-ucan",
    "src/features/account-takedown/set-takedown.test.mjs",
    "src/mail/admin-message.test.mjs",
    "spaces-kem-worker",
  ],
  protocol: [
    "oauth-stores",
    "oauth-protocol",
    "oauth-request-limits",
    "par-liveness",
    "protocol-methods",
    "database-boundary",
    "schema-migrations",
    "lifecycle",
    "legacy",
    "service-auth",
    "experience",
    "entryway-extras",
    "invite-management",
    "xrpc-security",
  ],
  migration: [
    "active-did-transfer",
    "repository-verification",
    "migration",
    "migration-recovery",
    "migration-admission",
    "migration-drain-moves",
    "migration-admin-moves",
    "migration-payload",
    "synthetic-client",
    "external-workflow",
    "migration-boundary",
    "migration-custody",
    "managed-move-spaces",
    "incoming-arrival-admission",
    "incoming-arrival-storage",
    "incoming-arrival-storage-claims",
    "incoming-arrival-storage-journal",
    "public-return",
  ],
  registry: [
    "admin-interface",
    "admin-store",
    "admin-keys",
    "operator-groups",
    "admin-sign-in",
    "runtime-settings-store",
    "resend-webhook-settings",
    "authority-phase",
    "pds-registry",
    "pds-registry-enrollment",
    "pds-reference-proof",
    "pds-reference-proof-state",
    "pds-reference-proof-moves",
    "pds-health",
    "pds-health-incidents",
    "pds-health-sweep",
    "pds-lifecycle",
    "pds-drain",
    "pds-drain-worker",
    "pds-drain-measurement",
    "multi-node-workers",
    "multi-node-measurement",
    "pds-retirement-blockers",
    "pds-retirement",
    "pds-unused-move-keys",
    "pds-host-successor",
    "pds-registry-rotation",
    "pds-registry-routes",
    "pds-registry-targets",
    "pds-import",
    "pds-key-rotation",
    "pds-trust-rotation-and-guards",
    "spaces-migration-store",
  ],
  routes: [
    "log-redaction",
    "readiness-diagnostics-abuse",
    "src/features/email-login/routes.test.mjs",
    "src/features/account-settings/operation-recovery-routes.test.mjs",
  ],
};

export function databaseFiles(domain) {
  if (domain && !Object.hasOwn(databaseDomains, domain))
    throw new Error(`Unknown database domain: ${domain}`);
  return (
    domain ? databaseDomains[domain] : Object.values(databaseDomains).flat()
  ).map((name) =>
    name.startsWith("src/") ? name : `tests/contracts/${name}.test.mjs`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv[2] === "--matrix" && process.argv.length === 3)
    console.log(
      JSON.stringify([...Object.keys(databaseDomains), "postgresql-profile"]),
    );
  else if (
    process.argv[2] === "--validate" &&
    process.argv.length === 4 &&
    process.argv[3]
  )
    databaseFiles(process.argv[3]);
  else
    throw new Error(
      "Usage: database-domains.mjs --matrix | --validate <domain>",
    );
}

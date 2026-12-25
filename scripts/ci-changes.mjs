#!/usr/bin/env node
/**
 * Fail-closed CI change classifier.
 *
 * Maps changed repository paths on pull requests to the minimal safe set of CI
 * jobs and PostgreSQL database domains. Any non-PR event (push to main,
 * merge_group, workflow_dispatch), PR with the `run-full-ci` label, empty diff,
 * shared-core file, or unrecognized path falls back to running the full suite.
 */
import { execFileSync } from "node:child_process";
import { accessSync, appendFileSync, constants } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SYSTEM_BIN_DIRS = ["/usr/bin", "/bin", "/usr/local/bin"];

function resolveSystemBinary(name, envVar) {
  const override = envVar ? process.env[envVar] : undefined;
  if (override && isAbsolute(override)) {
    accessSync(override, constants.X_OK);
    return override;
  }
  for (const dir of SYSTEM_BIN_DIRS) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next fixed directory
    }
  }
  throw new Error(`Required system binary not found: ${name}`);
}
import {
  databaseDomains,
  databaseFiles,
} from "../tests/support/database-domains.mjs";

const ALL_DB_DOMAINS = Object.keys(databaseDomains);
const DATABASE_FILE_TO_DOMAIN = new Map();
for (const domain of ALL_DB_DOMAINS) {
  for (const file of databaseFiles(domain)) {
    DATABASE_FILE_TO_DOMAIN.set(file, domain);
  }
}

const DOCS_ONLY = [
  /^docs\//,
  /^\.agents\/skills\//,
  /^[^/]+\.md$/,
  /^\.changeset\//,
  /^(?:LICENSE|NOTICE)$/,
  /^\.github\/CODEOWNERS$/,
];

const TRANSFER_HELPER_ONLY = [
  /^tests\/support\/(?:departure-facts|managed-return|outgoing-moover|prepare-outgoing-moover|run-outgoing-moover)/,
  /^tests\/support\/helpers\/(?:departure-facts|outward-sandbox)/,
  /^tests\/support\/spare-may-differ\.json$/,
  /^tests\/browser\/(?:departure-facts|outgoing-moover|transfer-history)\.spec\.mjs$/,
];

const RULES = [
  {
    name: "ui",
    patterns: [
      /^src\/ui\//,
      /\.svelte$/,
      /^scripts\/build-svelte\.mjs$/,
      /^tsconfig\.svelte\.json$/,
    ],
    enable: {
      browser_account: true,
      browser_oauth: true,
      build_images: true,
    },
  },
  {
    name: "spaces",
    patterns: [
      /^tests\/contracts\/spaces-qualification\.test\.mjs$/,
      /^src\/features\/spaces-migration\//,
    ],
    enable: {
      spaces: true,
      build_images: true,
    },
  },
  {
    name: "pds-migration",
    patterns: [/^src\/features\/pds-migration\//],
    enable: {
      database_pg: true,
      domains: ["registry", "migration"],
      registry: true,
      browser_account: true,
      browser_oauth: true,
      spaces: true,
      build_images: true,
    },
  },
  {
    name: "registry",
    patterns: [
      /^src\/features\/admin\//,
      /^src\/database\/admin-store\.port\.ts$/,
      /^src\/database\/drizzle\/admin-(?:sign-in|store)\.ts$/,
      /^src\/database\/drizzle\/pds-/,
      /^src\/database\/pds-/,
      /^src\/pds\//,
      /^scripts\/authority-backup\.mjs$/,
      /^tests\/browser\/registry-/,
      /^tests\/browser\/(?:support\/)?admin-/,
      /^tests\/contracts\/admin-/,
      /^tests\/contracts\/pds-/,
      /^tests\/contracts\/authority-phase\.test\.mjs$/,
      /^tests\/contracts\/registry-/,
    ],
    enable: {
      database_pg: true,
      domains: ["registry"],
      registry: true,
      rollout: true,
      browser_oauth: true,
      build_images: true,
    },
  },
  {
    // Files owned by the multi-node rollout tests.
    name: "rollout",
    patterns: [
      /^tests\/atmosphere\/registry-skew\.mjs$/,
      /^tests\/atmosphere\/stacks\/registry-skew\.yaml$/,
      /^tests\/support\/prepare-registry-skew\.mjs$/,
      /^tests\/browser\/rolling-restart-two-node\.spec\.mjs$/,
      /^tests\/support\/rolling-restart-/,
      /^ingress\//,
    ],
    enable: {
      rollout: true,
      image_smoke: true,
      build_images: true,
    },
  },
  {
    // Code on the flows the rolling-restart journey holds across a restart:
    // sign-in codes, OAuth authorization and sessions.
    name: "rolling-restart-flows",
    patterns: [
      /^src\/features\/oauth-authorization\//,
      /^src\/oauth\//,
      /^src\/features\/email-login\//,
      /^src\/accounts\//,
    ],
    enable: {
      rollout: true,
      build_images: true,
    },
  },
  {
    name: "incoming-and-migration",
    patterns: [
      /^src\/features\/external-migration\//,
      /^src\/accounts\/pending-arrival/,
      /^src\/database\/arrival-admission\.ts$/,
      /^src\/database\/active-did-transfer\.port\.ts$/,
      /^src\/database\/migration-journal\.port\.ts$/,
      /^src\/database\/drizzle\/migration/,
      /^src\/database\/drizzle\/active-did-transfer\.ts$/,
      /^tests\/browser\/incoming-/,
      /^tests\/browser\/external-migration/,
      /^tests\/browser\/public-return-roundtrip\.spec\.mjs$/,
      /^tests\/contracts\/(?:incoming-|migration|external-|staged-|repository-verification|active-did-transfer|kem-signed)/,
    ],
    enable: {
      database_pg: true,
      domains: ["migration"],
      incoming: true,
      migration: true,
      build_images: true,
    },
  },
  {
    name: "oauth",
    patterns: [
      /^src\/features\/oauth-authorization\//,
      /^src\/features\/connected-apps\//,
      /^src\/oauth\//,
      /^src\/database\/oauth-/,
      /^src\/database\/drizzle\/oauth-/,
      /^tests\/browser\/(?:browser-oauth\.spec\.mjs|oauth-|account-chooser|consent-map|hinted-code-limit)/,
      /^tests\/contracts\/(?:oauth-|service-auth|legacy|entryway-extras|xrpc-security|database-boundary|lifecycle|experience)/,
    ],
    enable: {
      database_pg: true,
      domains: ["protocol"],
      browser_oauth: true,
      spaces: true,
      build_images: true,
    },
  },
  {
    name: "accounts",
    patterns: [
      /^src\/features\/(?:email-login|account-registration|account-settings|account-deletion|handle-change|account-recovery)\//,
      /^src\/accounts\//,
      /^src\/database\/drizzle\/account-/,
      /^tests\/browser\/(?:browser\.spec\.mjs|account-console|account-confirm|migration-console|experience-browser|shared-email-lookups)/,
      /^tests\/contracts\/(?:account-|custody-history|plc-|reconciliation-|operation-ownership|mail-ownership|shared-authentication|log-redaction)/,
    ],
    enable: {
      database_pg: true,
      domains: ["identity", "operations", "routes"],
      browser_account: true,
      browser_oauth: true,
      faults: true,
      build_images: true,
    },
  },
  {
    name: "image",
    patterns: [
      /^Dockerfile$/,
      /^\.dockerignore$/,
      /^ingress\//,
      /^scripts\/container-entrypoint\.sh$/,
      /^scripts\/generate-secrets\.mjs$/,
      /^scripts\/authority-backup\.mjs$/,
      /^scripts\/rotate-plc-keys\.mjs$/,
      /^tests\/support\/container-smoke\.sh$/,
    ],
    enable: {
      image_smoke: true,
    },
  },
];

function fullSuite(reason) {
  return {
    full: true,
    reason,
    run_transfer_helpers: true,
    run_build_images: true,
    run_image_smoke: true,
    run_database_pg: true,
    database_domains: [...ALL_DB_DOMAINS],
    run_browser_account: true,
    run_browser_oauth: true,
    run_migration: true,
    run_faults: true,
    run_crash: true,
    run_registry: true,
    run_incoming: true,
    run_profiles: true,
    run_rollout: true,
    run_spaces: true,
  };
}

const RULE_FLAG_MAP = [
  ["build_images", "run_build_images"],
  ["image_smoke", "run_image_smoke"],
  ["database_pg", "run_database_pg"],
  ["browser_account", "run_browser_account"],
  ["browser_oauth", "run_browser_oauth"],
  ["migration", "run_migration"],
  ["faults", "run_faults"],
  ["crash", "run_crash"],
  ["registry", "run_registry"],
  ["incoming", "run_incoming"],
  ["profiles", "run_profiles"],
  ["rollout", "run_rollout"],
  ["spaces", "run_spaces"],
];

function applyRuleEnable(plan, enable) {
  for (const [sourceKey, targetKey] of RULE_FLAG_MAP) {
    if (enable[sourceKey]) plan[targetKey] = true;
  }
  for (const domain of enable.domains ?? []) {
    plan.database_domains.add(domain);
  }
}

function applyFileToPlan(plan, file) {
  if (DOCS_ONLY.some((pattern) => pattern.test(file))) return true;
  if (TRANSFER_HELPER_ONLY.some((pattern) => pattern.test(file))) {
    plan.run_transfer_helpers = true;
    return true;
  }
  const dbDomain = DATABASE_FILE_TO_DOMAIN.get(file);
  if (dbDomain) {
    plan.run_database_pg = true;
    plan.database_domains.add(dbDomain);
    return true;
  }
  const matchingRules = RULES.filter((rule) =>
    rule.patterns.some((pattern) => pattern.test(file)),
  );
  if (matchingRules.length === 0) return false;
  for (const rule of matchingRules) {
    applyRuleEnable(plan, rule.enable);
  }
  return true;
}

export function classifyChanges({ event = "", files = [], labels = [] } = {}) {
  if (event !== "pull_request") {
    return fullSuite(`event:${event || "unknown"}`);
  }
  if (labels.includes("run-full-ci")) {
    return fullSuite("label:run-full-ci");
  }
  const normalized = files
    .map((f) => f.trim().replace(/^\.\//, ""))
    .filter(Boolean);
  if (normalized.length === 0) {
    return fullSuite("empty-diff");
  }

  const plan = {
    full: false,
    reason: "selective",
    run_transfer_helpers: false,
    run_build_images: false,
    run_image_smoke: false,
    run_database_pg: false,
    database_domains: new Set(),
    run_browser_account: false,
    run_browser_oauth: false,
    run_migration: false,
    run_faults: false,
    run_crash: false,
    run_registry: false,
    run_incoming: false,
    run_profiles: false,
    run_rollout: false,
    run_spaces: false,
  };

  for (const file of normalized) {
    if (!applyFileToPlan(plan, file)) {
      return fullSuite(`shared-or-unmapped:${file}`);
    }
  }

  return {
    ...plan,
    database_domains: ALL_DB_DOMAINS.filter((d) =>
      plan.database_domains.has(d),
    ),
  };
}

function readChangedFiles(base, head) {
  const gitBinary = resolveSystemBinary("git", "ENTRYWAY_GIT_BIN");
  const out = execFileSync(
    gitBinary,
    ["diff", "--no-renames", "--name-only", `${base}...${head}`],
    { encoding: "utf8" },
  );
  return out.split("\n").filter(Boolean);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const event = flag("--event") ?? process.env.GITHUB_EVENT_NAME ?? "";
  const base = flag("--base") ?? process.env.CI_BASE_SHA;
  const head = flag("--head") ?? process.env.CI_HEAD_SHA ?? "HEAD";
  const labels = (flag("--labels") ?? process.env.CI_PR_LABELS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let files = [];
  if (event === "pull_request" && base) {
    try {
      files = readChangedFiles(base, head);
    } catch {
      files = [];
    }
  }
  const result = classifyChanges({ event, files, labels });
  console.log(JSON.stringify(result, null, 2));

  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) {
    const lines = [];
    for (const [key, value] of Object.entries(result)) {
      if (Array.isArray(value)) {
        lines.push(`${key}=${JSON.stringify(value)}`);
      } else {
        lines.push(`${key}=${String(value)}`);
      }
    }
    appendFileSync(outputPath, `${lines.join("\n")}\n`);
  }
}

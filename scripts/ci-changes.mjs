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
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { databaseDomains } from "../tests/support/database-domains.mjs";

const ALL_DB_DOMAINS = Object.keys(databaseDomains);

const DOCS_ONLY = [
  /^docs\//,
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
    name: "registry",
    patterns: [
      /^src\/features\/pds-migration\//,
      /^src\/database\/drizzle\/pds-/,
      /^src\/database\/pds-/,
      /^src\/pds\//,
      /^scripts\/pds-registry\.mjs$/,
      /^tests\/browser\/registry-/,
      /^tests\/contracts\/pds-/,
      /^tests\/contracts\/authority-phase\.test\.mjs$/,
      /^tests\/contracts\/registry-/,
    ],
    enable: {
      database_pg: true,
      domains: ["registry"],
      registry: true,
      browser_oauth: true,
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
      /^tests\/browser\/(?:browser|browser-oauth|oauth-|account-chooser|consent-map|hinted-code-limit)/,
      /^tests\/contracts\/(?:oauth-|service-auth|legacy|entryway-extras|xrpc-security|database-boundary|lifecycle|experience)/,
    ],
    enable: {
      database_pg: true,
      domains: ["protocol"],
      browser_oauth: true,
      build_images: true,
    },
  },
  {
    name: "accounts",
    patterns: [
      /^src\/features\/(?:email-login|account-registration|account-settings|account-deletion|handle-change|account-recovery)\//,
      /^src\/accounts\//,
      /^src\/database\/drizzle\/account-/,
      /^tests\/browser\/(?:account-console|account-confirm|migration-console|experience-browser|shared-email-lookups)/,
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
  };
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
  };

  for (const file of normalized) {
    if (DOCS_ONLY.some((pattern) => pattern.test(file))) continue;
    if (TRANSFER_HELPER_ONLY.some((pattern) => pattern.test(file))) {
      plan.run_transfer_helpers = true;
      continue;
    }
    let matched = false;
    for (const rule of RULES) {
      if (!rule.patterns.some((pattern) => pattern.test(file))) continue;
      matched = true;
      const e = rule.enable;
      if (e.build_images) plan.run_build_images = true;
      if (e.image_smoke) plan.run_image_smoke = true;
      if (e.database_pg) plan.run_database_pg = true;
      if (e.domains) {
        for (const d of e.domains) plan.database_domains.add(d);
      }
      if (e.browser_account) plan.run_browser_account = true;
      if (e.browser_oauth) plan.run_browser_oauth = true;
      if (e.migration) plan.run_migration = true;
      if (e.faults) plan.run_faults = true;
      if (e.crash) plan.run_crash = true;
      if (e.registry) plan.run_registry = true;
      if (e.incoming) plan.run_incoming = true;
      if (e.profiles) plan.run_profiles = true;
    }
    if (!matched) {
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
  const out = execFileSync(
    "git",
    ["diff", "--name-only", `${base}...${head}`],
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

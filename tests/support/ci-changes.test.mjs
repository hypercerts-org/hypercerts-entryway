import assert from "node:assert/strict";
import test from "node:test";
import { classifyChanges } from "../../scripts/ci-changes.mjs";
import { databaseDomains } from "./database-domains.mjs";

const allDomains = Object.keys(databaseDomains);

test("non-PR events and run-full-ci label always select the full suite", () => {
  for (const event of ["push", "merge_group", "workflow_dispatch"]) {
    const plan = classifyChanges({ event, files: ["docs/testing.md"] });
    assert.equal(plan.full, true);
    assert.deepEqual(plan.database_domains, allDomains);
    assert.equal(plan.run_profiles, true);
    assert.equal(plan.run_rollout, true);
    assert.equal(plan.run_spaces, true);
    assert.equal(plan.run_transfer_helpers, true);
  }
  const labeled = classifyChanges({
    event: "pull_request",
    files: ["docs/testing.md"],
    labels: ["run-full-ci"],
  });
  assert.equal(labeled.full, true);
});

test("docs-only PR skips all Docker and live AiaB jobs", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: [
      "docs/testing.md",
      "README.md",
      ".changeset/note.md",
      ".agents/skills/writing-tests/SKILL.md",
    ],
  });
  assert.equal(plan.full, false);
  assert.equal(plan.run_build_images, false);
  assert.equal(plan.run_image_smoke, false);
  assert.equal(plan.run_database_pg, false);
  assert.deepEqual(plan.database_domains, []);
  assert.equal(plan.run_browser_account, false);
  assert.equal(plan.run_browser_oauth, false);
  assert.equal(plan.run_registry, false);
  assert.equal(plan.run_incoming, false);
  assert.equal(plan.run_rollout, false);
  assert.equal(plan.run_profiles, false);
  assert.equal(plan.run_spaces, false);
  assert.equal(plan.run_transfer_helpers, false);
});

test("transfer-helper-only PR enables transfer helpers without live AiaB jobs", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: ["tests/support/outgoing-moover-preflight.mjs"],
  });
  assert.equal(plan.full, false);
  assert.equal(plan.run_transfer_helpers, true);
  assert.equal(plan.run_build_images, false);
  assert.equal(plan.run_database_pg, false);
});

test("registry-only PR runs registry DB domain and registry E2E", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: ["src/database/drizzle/pds-custody-proof.ts"],
  });
  assert.equal(plan.full, false);
  assert.equal(plan.run_database_pg, true);
  assert.deepEqual(plan.database_domains, ["registry"]);
  assert.equal(plan.run_registry, true);
  assert.equal(plan.run_browser_oauth, true);
  assert.equal(plan.run_rollout, true);
  assert.equal(plan.run_incoming, false);
  assert.equal(plan.run_profiles, false);
});

test("admin feature PR runs registry DB domain and registry E2E", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: ["src/features/admin/operations.ts"],
  });
  assert.equal(plan.full, false);
  assert.equal(plan.run_database_pg, true);
  assert.deepEqual(plan.database_domains, ["registry"]);
  assert.equal(plan.run_registry, true);
});

test("the admin console and its browser spec select the browser-oauth job", () => {
  for (const file of [
    "src/features/admin/pages.ts",
    "tests/browser/admin-console.spec.mjs",
    "tests/browser/support/admin-session.mjs",
  ]) {
    const plan = classifyChanges({ event: "pull_request", files: [file] });
    assert.equal(plan.full, false, file);
    assert.equal(plan.run_browser_oauth, true, file);
    assert.equal(plan.run_build_images, true, file);
  }
});

test("UI/Svelte PR runs browser suites without database or registry suites", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: ["src/ui/Layout.svelte"],
  });
  assert.equal(plan.full, false);
  assert.equal(plan.run_browser_account, true);
  assert.equal(plan.run_browser_oauth, true);
  assert.equal(plan.run_build_images, true);
  assert.equal(plan.run_database_pg, false);
  assert.equal(plan.run_registry, false);
});

test("pds-migration PR selects registry and migration domains plus both browser groups", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: ["src/features/pds-migration/move-between-pds.mjs"],
  });
  assert.equal(plan.full, false);
  assert.equal(plan.run_database_pg, true);
  assert.deepEqual(plan.database_domains, ["migration", "registry"]);
  assert.equal(plan.run_registry, true);
  assert.equal(plan.run_browser_account, true);
  assert.equal(plan.run_browser_oauth, true);
});

test("registered database contract files route to their exact inventory domain", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: ["tests/contracts/external-operation-ownership.test.mjs"],
  });
  assert.equal(plan.full, false);
  assert.equal(plan.run_database_pg, true);
  assert.deepEqual(plan.database_domains, ["operations"]);
});

test("browser.spec.mjs routes to browser-account and browser-oauth.spec.mjs routes to browser-oauth", () => {
  const accountPlan = classifyChanges({
    event: "pull_request",
    files: ["tests/browser/browser.spec.mjs"],
  });
  assert.equal(accountPlan.run_browser_account, true);
  const oauthPlan = classifyChanges({
    event: "pull_request",
    files: ["tests/browser/browser-oauth.spec.mjs"],
  });
  assert.equal(oauthPlan.run_browser_oauth, true);
  assert.equal(oauthPlan.run_browser_account, false);
});

test("public-return-roundtrip.spec.mjs routes to incoming-and-migration", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: ["tests/browser/public-return-roundtrip.spec.mjs"],
  });
  assert.equal(plan.full, false);
  assert.equal(plan.run_database_pg, true);
  assert.deepEqual(plan.database_domains, ["migration"]);
  assert.equal(plan.run_incoming, true);
  assert.equal(plan.run_migration, true);
  assert.equal(plan.run_build_images, true);
  assert.equal(plan.run_registry, false);
});

test("shared core and unknown paths fail closed to the full suite", () => {
  for (const file of [
    "src/database/connection.ts",
    "src/database/schema/postgresql.ts",
    "src/app.mjs",
    "package-lock.json",
    ".github/workflows/ci.yml",
    "tests/local.sh",
    "tests/atmosphere/pds-release.json",
    "completely-new-root-file.txt",
  ]) {
    const plan = classifyChanges({ event: "pull_request", files: [file] });
    assert.equal(plan.full, true, file);
    assert.deepEqual(plan.database_domains, allDomains, file);
  }
});

test("a change to the rollout tests runs the rollout gate and nothing wider", () => {
  for (const file of [
    "tests/atmosphere/registry-skew.mjs",
    "tests/atmosphere/stacks/registry-skew.yaml",
    "tests/support/prepare-registry-skew.mjs",
    "tests/browser/rolling-restart-two-node.spec.mjs",
    "tests/support/rolling-restart-loop.mjs",
  ]) {
    const plan = classifyChanges({ event: "pull_request", files: [file] });
    assert.equal(plan.full, false, file);
    assert.equal(plan.run_rollout, true, file);
    assert.equal(plan.run_build_images, true, file);
    assert.equal(plan.run_image_smoke, true, file);
    assert.equal(plan.run_registry, false, file);
    assert.equal(plan.run_database_pg, false, file);
    assert.equal(plan.run_profiles, false, file);
  }
});

test("sign-in, OAuth and account code runs the rollout gate and keeps its other gates", () => {
  for (const file of [
    "src/features/oauth-authorization/x.ts",
    "src/oauth/x.ts",
    "src/features/email-login/x.ts",
    "src/accounts/x.mjs",
  ]) {
    const plan = classifyChanges({ event: "pull_request", files: [file] });
    assert.equal(plan.full, false, file);
    assert.equal(plan.run_rollout, true, file);
    assert.equal(plan.run_build_images, true, file);
    assert.equal(plan.run_database_pg, true, file);
    assert.equal(plan.run_browser_oauth, true, file);
  }
});

test("an ingress change runs the image smoke and the rollout gate", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: ["ingress/Caddyfile"],
  });
  assert.equal(plan.full, false);
  assert.equal(plan.run_image_smoke, true);
  assert.equal(plan.run_rollout, true);
  assert.equal(plan.run_build_images, true);
});

test("a change to the config fingerprint stays fail-closed to the full suite", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: ["src/http/config-fingerprint.ts"],
  });
  assert.equal(plan.full, true);
  assert.equal(plan.run_rollout, true);
});

test("a shared file next to the rollout tests still selects everything", () => {
  const plan = classifyChanges({
    event: "pull_request",
    files: [
      "tests/atmosphere/registry-skew.mjs",
      "tests/support/run-registry-bootstrap.sh",
    ],
  });
  assert.equal(plan.full, true);
  assert.equal(plan.run_rollout, true);
});

test("operator backup and PLC rotation scripts trigger the expected gates", () => {
  const backupPlan = classifyChanges({
    event: "pull_request",
    files: ["scripts/authority-backup.mjs"],
  });
  assert.equal(backupPlan.full, false);
  assert.equal(backupPlan.run_image_smoke, true);
  assert.equal(backupPlan.run_database_pg, true);
  assert.deepEqual(backupPlan.database_domains, ["registry"]);

  const plcPlan = classifyChanges({
    event: "pull_request",
    files: ["scripts/rotate-plc-keys.mjs"],
  });
  assert.equal(plcPlan.full, false);
  assert.equal(plcPlan.run_image_smoke, true);
});

test("spaces qualification and spaces-migration changes select the spaces job", () => {
  for (const file of [
    "tests/contracts/spaces-qualification.test.mjs",
    "src/features/spaces-migration/worker.ts",
  ]) {
    const plan = classifyChanges({ event: "pull_request", files: [file] });
    assert.equal(plan.full, false, file);
    assert.equal(plan.run_spaces, true, file);
    assert.equal(plan.run_build_images, true, file);
    assert.equal(plan.run_database_pg, false, file);
  }
});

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
    files: ["docs/testing.md", "README.md", ".changeset/note.md"],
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
  assert.equal(plan.run_profiles, false);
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
  assert.equal(plan.run_incoming, false);
  assert.equal(plan.run_profiles, false);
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

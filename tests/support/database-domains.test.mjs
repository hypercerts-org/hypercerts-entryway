import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  existsSync,
  readFileSync,
  mkdtempSync,
  copyFileSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { databaseDomains, databaseFiles } from "./database-domains.mjs";

test("database domains partition the complete database contract suite", () => {
  const expected =
    `custody-history plc-policy plc-signing account-access account-directory account-schema account-departure-storage account-departure-cutoff account-departure account-departure-verifier account-security account-completion own-domain-handles reconciliation-admission oauth-stores oauth-protocol oauth-request-limits par-liveness protocol-methods database-boundary schema-migrations lifecycle operation-ownership external-operation-ownership dependency-fault-matrix repository-verification migration migration-recovery migration-admission migration-drain-moves migration-admin-moves migration-payload mail-ownership shared-authentication schedule-deletion admin-delete-account admin-account-actions admin-key-gateway admin-read-proxy admin-ucan admin-keys synthetic-client legacy service-auth experience entryway-extras invite-management plc-rejection xrpc-security external-workflow migration-boundary migration-custody managed-move-spaces incoming-arrival-admission incoming-arrival-storage incoming-arrival-storage-claims incoming-arrival-storage-journal public-return active-did-transfer log-redaction readiness-diagnostics-abuse admin-interface admin-store operator-groups admin-sign-in runtime-settings-store resend-webhook-settings authority-phase pds-registry pds-registry-enrollment pds-reference-proof pds-reference-proof-state pds-reference-proof-moves pds-health pds-health-incidents pds-health-sweep pds-lifecycle pds-drain pds-drain-worker pds-drain-measurement multi-node-workers multi-node-measurement pds-retirement-blockers pds-retirement pds-unused-move-keys pds-host-successor pds-registry-rotation pds-registry-routes pds-registry-targets pds-import pds-key-rotation pds-trust-rotation-and-guards spaces-migration-store spaces-kem-publish spaces-kem-worker`
      .split(" ")
      .map((name) => `tests/contracts/${name}.test.mjs`)
      .concat([
        "src/features/email-login/routes.test.mjs",
        "src/features/account-settings/operation-recovery-routes.test.mjs",
        "src/features/account-takedown/set-takedown.test.mjs",
        "src/mail/admin-message.test.mjs",
      ]);
  const shards = Object.keys(databaseDomains).flatMap(databaseFiles);
  assert.equal(new Set(shards).size, shards.length);
  assert.deepEqual([...shards].sort(), expected.sort());
  assert.deepEqual(databaseFiles(), shards);
  assert.ok(shards.every(existsSync));
  assert.throws(() => databaseFiles("unknown"), /Unknown database domain/);
});

test("CI database-pg matrix uses changes domains on services: postgres and feeds ci-gate", () => {
  const matrix = spawnSync(
    process.execPath,
    ["tests/support/database-domains.mjs", "--matrix"],
    { encoding: "utf8" },
  );
  assert.equal(matrix.status, 0);
  assert.deepEqual(JSON.parse(matrix.stdout), [
    ...Object.keys(databaseDomains),
    "postgresql-profile",
  ]);
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  const dbPg = ci.match(/^ {2}database-pg:\n[\s\S]*?(?=^ {2}[\w-]+:)/m)?.[0];
  const gate = ci.match(/^ {2}ci-gate:\n[\s\S]*$/m)?.[0];
  assert.ok(dbPg, "database-pg job missing");
  assert.ok(gate, "ci-gate job missing");
  assert.match(
    dbPg,
    /domain: \$\{\{ fromJSON\(needs\.changes\.outputs\.database_domains\) \}\}/,
  );
  assert.match(dbPg, /fail-fast: false/);
  assert.match(dbPg, /services:\n\s+postgres:/);
  assert.match(dbPg, /CONTRACT_DATABASE_BACKEND: postgresql/);
  assert.match(gate, /if: always\(\)/);
  assert.match(gate, /database-pg/);
});

test("inventory CLI works from a checkout path containing #", () => {
  const directory = mkdtempSync(join(tmpdir(), "database-#-"));
  try {
    const file = join(directory, "database-domains.mjs");
    copyFileSync("tests/support/database-domains.mjs", file);
    const result = spawnSync(process.execPath, [file, "--matrix"], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), [
      ...Object.keys(databaseDomains),
      "postgresql-profile",
    ]);
    for (const args of [
      [],
      ["--validate"],
      ["--validate", ""],
      ["--validate", "invalid"],
      ["--validate", "--matrix"],
      ["--matrix", "extra"],
    ]) {
      assert.notEqual(spawnSync(process.execPath, [file, ...args]).status, 0);
    }
    assert.equal(
      spawnSync(process.execPath, [file, "--validate", "routes"]).status,
      0,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shell rejects invalid selectors before creating a sandbox", () => {
  const directory = mkdtempSync(join(tmpdir(), "database-selector-"));
  try {
    const bin = join(directory, "bin");
    const dockerCalls = join(directory, "docker-calls");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "docker"),
      '#!/bin/sh\nprintf "docker called\\n" >> "$DOCKER_CALLS"\nexit 1\n',
      { mode: 0o755 },
    );
    for (const command of ["git", "aiab"]) {
      writeFileSync(join(bin, command), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
    }
    for (const domain of ["", "invalid", "--matrix"]) {
      const sandbox = join(directory, `sandbox-${domain || "empty"}`);
      const reports = join(directory, `reports-${domain || "empty"}`);
      const result = spawnSync(
        "bash",
        ["tests/local.sh", "fresh-group", "database-contracts"],
        {
          env: {
            PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(
              delimiter,
            ),
            HOME: directory,
            DATABASE_DOMAIN: domain,
            SANDBOX_PROJECT: "hypercerts-entryway-selector-test",
            SANDBOX_CHECKOUT: sandbox,
            ACCEPTANCE_REPORT_DIR: reports,
            DOCKER_CALLS: dockerCalls,
          },
          encoding: "utf8",
        },
      );
      assert.notEqual(result.status, 0);
      if (domain) {
        assert.ok(result.stderr.includes(`Unknown database domain: ${domain}`));
      } else {
        assert.match(result.stderr, /Usage: database-domains\.mjs/);
      }
      assert.equal(existsSync(sandbox), false);
      assert.equal(existsSync(reports), false);
      assert.equal(existsSync(dockerCalls), false);
      assert.doesNotMatch(result.stdout, /phase=.*status=started/);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

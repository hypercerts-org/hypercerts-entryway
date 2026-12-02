// Sandbox registry enrollment through the operator CLI, so every sandbox
// exercises the real onboarding path. `associate` stages, verifies, attests
// and associates every fixture host while the authority is in its bootstrap
// phase (where association needs an empty product authority) and then
// activates the registry-serving phase. `enable` waits for a fresh healthy
// sample per host and enables it. Fixed idempotency keys make a rerun after a
// partial failure replay the original result; a changed host fixture needs a
// fresh Compose project. Request and auth files live in a private mkdtemp
// directory and are removed afterwards; nothing is written to test artifacts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readSandboxConfig } from "./sandbox-hosts.mjs";

const mode = process.argv[2];
assert.ok(
  mode === "associate" || mode === "enable",
  "usage: enroll-registry.mjs associate|enable",
);
const config = await readSandboxConfig();
const hosts = config.pds;
assert.ok(Array.isArray(hosts) && hosts.length > 0, "MissingSandboxHosts");

const directory = await mkdtemp(join(tmpdir(), "registry-enroll-"));
try {
  const authFile = join(directory, "auth");
  await writeFile(authFile, config.adminPassword, { mode: 0o600 });
  const requestFile = join(directory, "request");
  const run = async (command, { host, revision, body } = {}) => {
    const args = [];
    if (host !== undefined) args.push("--host", host);
    if (revision !== undefined) args.push("--revision", String(revision));
    if (body !== undefined) {
      await writeFile(requestFile, JSON.stringify(body), { mode: 0o600 });
      args.push("--request-file", requestFile);
    }
    const result = spawnSync(
      process.execPath,
      [
        "scripts/pds-registry.mjs",
        command,
        "--url",
        config.issuer,
        "--auth-file",
        authFile,
        ...args,
      ],
      { encoding: "utf8", timeout: command === "check" ? 60_000 : 20_000 },
    );
    if (result.status !== 0)
      throw new Error(
        `Registry ${command} failed (${result.status}): ${result.stderr.trim()}`,
      );
    return JSON.parse(result.stdout);
  };

  if (mode === "associate") {
    const current = await run("phase");
    if (current.phase === "registry-serving") {
      // Dial addresses are part of the stored verifier policy fingerprint. A
      // change after association is not harmless; refuse instead of silently
      // re-authorizing, which would hide real configuration drift. A serving
      // host without a recorded policy is the same kind of drift: the
      // enrollment path always records one before activation.
      for (const host of hosts) {
        const status = await run("policy-status", { host: host.id });
        if (!status.current?.fingerprint || !status.intended?.fingerprint) {
          console.error(
            `code=REGISTRY_POLICY_MISSING: no recorded verifier policy for ${host.id}; use a fresh Compose project`,
          );
          process.exit(1);
        }
        if (status.current.fingerprint !== status.intended.fingerprint) {
          console.error(
            "code=REGISTRY_TARGETS_CHANGED: recorded verifier policy no longer matches this runtime; use a fresh Compose project",
          );
          process.exit(1);
        }
      }
      console.log(
        `registry-enroll phase=registry-serving hosts=${hosts.length} activated=false`,
      );
    } else {
      for (const [index, host] of hosts.entries()) {
        await run("stage", {
          body: {
            host: {
              hostId: host.id,
              serviceDid: host.did,
              publicUrl: host.url,
              internalUrl: host.url,
              order: index + 1,
            },
            credentials: {
              outboundPassword: host.adminPassword,
              inboundToken: host.callbackToken,
            },
            expectedRevision: 0,
            idempotencyKey: `enroll-stage-${host.id}`,
          },
        });
        const check = await run("check", { host: host.id, revision: 1 });
        const receipt = check.outbound.last;
        assert.equal(
          receipt.reason,
          "ok",
          `Outbound check failed for ${host.id}: ${receipt.reason}`,
        );
        const attestation = await run("attest", {
          host: host.id,
          body: {
            revision: 1,
            receiptId: receipt.receiptId,
            idempotencyKey: `enroll-attest-${host.id}`,
            emptyStock: true,
            manifestApplied: true,
            callbackCredentialApplied: true,
            // Synthetic by construction: the sandbox PDS already runs with its
            // declared configuration before the check, so no restart happens.
            restartedBeforeCheck: true,
          },
        });
        await run("associate", {
          host: host.id,
          body: {
            revision: 1,
            attestationId: attestation.attestationId,
            idempotencyKey: `enroll-associate-${host.id}`,
          },
        });
      }
      await run("activate", {
        body: { expectedGeneration: 1, commandKey: "enroll-activate" },
      });
      console.log(
        `registry-enroll phase=registry-serving hosts=${hosts.length} activated=true`,
      );
    }
  } else {
    const current = await run("phase");
    assert.equal(
      current.phase,
      "registry-serving",
      "enable requires the registry-serving phase",
    );
    let enabled = 0;
    for (const host of hosts) {
      const deadline = Date.now() + 30_000;
      let lifecycleVersion;
      for (;;) {
        const detail = await run("show", { host: host.id });
        if (
          detail.health &&
          detail.health.state === "healthy" &&
          detail.health.fresh
        ) {
          lifecycleVersion = detail.host.lifecycleVersion;
          break;
        }
        if (Date.now() > deadline)
          throw new Error(`No fresh healthy sample for ${host.id}`);
        await delay(1_000);
      }
      await run("lifecycle", {
        host: host.id,
        body: {
          command: "enable",
          revision: 1,
          expectedLifecycleVersion: lifecycleVersion,
          commandKey: `enroll-enable-${host.id}`,
        },
      });
      enabled += 1;
    }
    const list = await run("list");
    for (const host of hosts) {
      const row = list.hosts.find((item) => item.hostId === host.id);
      assert.ok(row, `Registry host ${host.id} is missing`);
      assert.equal(row.association, "associated", `${host.id} association`);
      assert.equal(row.lifecycle, "enabled", `${host.id} lifecycle`);
    }
    console.log(
      `registry-enroll phase=registry-serving hosts=${hosts.length} enabled=${enabled}`,
    );
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}

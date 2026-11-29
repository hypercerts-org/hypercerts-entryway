import { registryRequest, validateRegistryOrigin } from "./registry-http.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const config = JSON.parse(
  await readFile(process.env.SERVICE_CONFIG_PATH, "utf8"),
);
validateRegistryOrigin(config.issuer);
const alternate = JSON.parse(
  await readFile("/config/outbound-pds1.json", "utf8"),
);
const pds = alternate.pds.find((host) => host.id === "pds1");
const directory = await mkdtemp(join(tmpdir(), "entryway-qualification-"));
try {
  const authFile = join(directory, "auth"),
    requestFile = join(directory, "request");
  await writeFile(authFile, config.adminPassword, { mode: 0o600 });
  const cli = (command, extra = []) =>
    spawnSync(
      process.execPath,
      [
        "scripts/pds-registry.mjs",
        command,
        "--url",
        config.issuer,
        "--auth-file",
        authFile,
        ...extra,
      ],
      { encoding: "utf8", env: process.env, timeout: 20_000 },
    );
  const trust = cli("trust");
  assert.equal(trust.status, 0);
  assert.deepEqual(JSON.parse(trust.stdout), {
    issuer: config.issuer,
    serviceDid: config.serviceDid,
    jwtPublicKeyHex: config.jwtPublicHex,
    plcRotationKeyDid: config.plcRotationKeyDid,
  });
  const good = `qualified-${randomBytes(8).toString("hex")}`;
  const inboundToken = pds.callbackToken;
  async function stage(serviceDid, outboundPassword, expectedRevision) {
    const body = {
      host: {
        hostId: good,
        serviceDid,
        publicUrl: pds.url,
        internalUrl: pds.url,
        order: 1,
      },
      credentials: { outboundPassword, inboundToken },
      expectedRevision,
      idempotencyKey: randomBytes(16).toString("hex"),
    };
    await writeFile(requestFile, JSON.stringify(body), { mode: 0o600 });
    assert.equal(cli("stage", ["--request-file", requestFile]).status, 0);
    if (expectedRevision > 0) {
      const status = cli("policy-status", ["--host", good]);
      assert.equal(status.status, 0);
      const { current, intended } = JSON.parse(status.stdout);
      assert.equal(intended.revision, expectedRevision + 1);
      assert.equal(
        cli("policy", [
          "--host",
          good,
          "--revision",
          String(intended.revision),
          "--expected-generation",
          String(current.generation),
          "--fingerprint",
          intended.fingerprint,
        ]).status,
        0,
      );
    }
  }
  const check = (revision) =>
    cli("check", ["--host", good, "--revision", String(revision)]);
  await stage("did:web:wrong.example", pds.adminPassword, 0);
  const refused = check(1);
  assert.notEqual(refused.status, 0);
  const failed = JSON.parse(refused.stdout);
  assert.equal(failed.outbound.last.reason, "did-mismatch");
  assert.equal(failed.outbound.last.adminAttempted, false);
  assert.equal(failed.inbound, "unproven");

  await stage(pds.did, randomBytes(32).toString("base64url"), 1);
  const rejected = check(2);
  assert.notEqual(rejected.status, 0);
  const unauthenticated = JSON.parse(rejected.stdout).outbound.last;
  assert.equal(unauthenticated.reason, "admin-rejected");
  assert.equal(unauthenticated.adminAttempted, true);
  assert.equal(unauthenticated.adminOk, false);

  const enrollment = (command) =>
    cli(command, ["--host", good, "--request-file", requestFile]);
  const attest = async (revision, receiptId) => {
    await writeFile(
      requestFile,
      JSON.stringify({
        revision,
        receiptId,
        idempotencyKey: randomBytes(16).toString("hex"),
        emptyStock: true,
        manifestApplied: true,
        callbackCredentialApplied: true,
        restartedBeforeCheck: true,
      }),
    );
    return enrollment("attest");
  };
  assert.notEqual((await attest(2, unauthenticated.receiptId)).status, 0);
  await stage(pds.did, pds.adminPassword, 2);
  const passed = check(3);
  assert.equal(passed.status, 0);
  const successful = JSON.parse(passed.stdout);
  assert.equal(successful.outbound.last.reason, "ok");
  assert.equal(successful.outbound.last.publicDidOk, true);
  assert.equal(successful.outbound.last.internalDidOk, true);
  assert.equal(successful.outbound.last.publicMetadataOk, true);
  assert.equal(successful.outbound.last.internalMetadataOk, true);
  assert.equal(successful.outbound.last.adminAttempted, true);
  assert.equal(successful.outbound.last.adminOk, true);
  assert.equal(successful.inbound, "unproven");
  assert.equal(successful.association, "unassociated");
  const policyStatus = cli("policy-status", ["--host", good]);
  assert.equal(policyStatus.status, 0);
  const policy = JSON.parse(policyStatus.stdout);
  assert.equal(policy.current.generation, 3);
  assert.equal(policy.current.fingerprint, policy.intended.fingerprint);
  const transition = cli("policy", [
    "--host",
    good,
    "--revision",
    "3",
    "--expected-generation",
    "3",
    "--fingerprint",
    policy.intended.fingerprint,
  ]);
  assert.equal(transition.status, 0);
  assert.equal(JSON.parse(transition.stdout).policy.generation, 3);
  const wrongFingerprint =
    "0".repeat(64) === policy.intended.fingerprint
      ? "1".repeat(64)
      : "0".repeat(64);
  assert.notEqual(
    cli("policy", [
      "--host",
      good,
      "--revision",
      "3",
      "--expected-generation",
      "3",
      "--fingerprint",
      wrongFingerprint,
    ]).status,
    0,
  );
  assert.equal(successful.outbound.last.direction, "entryway-to-pds");
  assert.equal(successful.outbound.last.revision, 3);
  assert.equal(successful.outbound.last.generation, 3);
  assert.equal(successful.outbound.last.verifierVersion, 1);
  assert.match(
    successful.outbound.last.verifierPolicyFingerprint,
    /^[a-f0-9]{64}$/,
  );
  assert.equal(
    successful.outbound.last.expiresAt - successful.outbound.last.observedAt,
    600_000,
  );
  const detailResponse = await registryRequest(
    config.issuer,
    `/admin/pds-registry/hosts/${good}`,
    {
      headers: {
        authorization: `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`,
      },
    },
  );
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json();
  assert.equal(
    detail.manifest.fingerprint,
    successful.outbound.last.manifestFingerprint,
  );
  assert.equal(detail.manifest.manifest.stagedIncomingMigration, false);
  assert.equal(detail.manifest.manifest.hostId, good);
  assert.equal(detail.manifest.manifest.outboundCredentialVersion, 3);
  assert.equal(detail.manifest.manifest.inboundCredentialVersion, 3);
  assert.equal(detail.inbound, "unproven");
  assert.notEqual(check(2).status, 0);
  assert.notEqual((await attest(3, unauthenticated.receiptId)).status, 0);
  const attested = await attest(3, successful.outbound.last.receiptId);
  assert.equal(attested.status, 0);
  const { attestationId } = JSON.parse(attested.stdout);
  await writeFile(
    requestFile,
    JSON.stringify({ revision: 3, attestationId, idempotencyKey: "associate" }),
  );
  const associated = enrollment("associate");
  assert.equal(associated.status, 0);
  assert.deepEqual(JSON.parse(associated.stdout), {
    hostId: good,
    revision: 3,
    attestationId,
    association: "associated",
    lifecycle: "disabled",
    inbound: "unproven",
  });
  const callbackAuth = `Basic ${Buffer.from(`admin:${inboundToken}`).toString("base64")}`;
  const forbidden = await registryRequest(
    config.issuer,
    `/admin/pds-registry/hosts/${good}/callback/revoke`,
    {
      method: "POST",
      headers: {
        authorization: callbackAuth,
        "content-type": "application/json",
      },
      body: JSON.stringify({ revision: 3 }),
    },
  );
  assert.equal(forbidden.status, 401);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = cli("revoke-callback", ["--host", good, "--revision", "3"]);
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), { revoked: true });
  }
  console.log(
    "stock registry readiness: authenticated revision associated disabled; wrong DID, password and revision refused; inbound unobserved",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

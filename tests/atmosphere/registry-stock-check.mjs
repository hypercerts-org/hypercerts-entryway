import {
  adminAuthorization,
  registryRequest,
  validateRegistryOrigin,
} from "./registry-http.mjs";
import { openRegistryCli } from "../support/registry-cli.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

const config = JSON.parse(
  await readFile(process.env.SERVICE_CONFIG_PATH, "utf8"),
);
validateRegistryOrigin(config.issuer);
const alternate = JSON.parse(
  await readFile("/config/outbound-pds1.json", "utf8"),
);
const pds = alternate.pds.find((host) => host.id === "pds1");
const cli = await openRegistryCli({
  issuer: config.issuer,
  adminPassword: config.adminPassword,
});
try {
  assert.deepEqual(await cli.run("trust"), {
    issuer: config.issuer,
    serviceDid: config.serviceDid,
    jwtPublicKeyHex: config.jwtPublicHex,
    plcRotationKeyDid: config.plcRotationKeyDid,
  });
  const good = `checked-${randomBytes(8).toString("hex")}`;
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
    await cli.run("stage", { body });
    if (expectedRevision > 0) {
      const { current, intended } = await cli.run("policy-status", {
        host: good,
      });
      assert.equal(intended.revision, expectedRevision + 1);
      await cli.run("policy", {
        host: good,
        revision: intended.revision,
        body: {
          expectedGeneration: current.generation,
          fingerprint: intended.fingerprint,
        },
      });
    }
  }
  const check = (revision) => cli.runRaw("check", { host: good, revision });

  await stage("did:web:wrong.example", pds.adminPassword, 0);
  const refused = await check(1);
  assert.notEqual(refused.status, 0);
  const failed = refused.data;
  assert.equal(failed.outbound.last.reason, "did-mismatch");
  assert.equal(failed.outbound.last.adminAttempted, false);
  assert.equal(failed.inbound, "unproven");

  await stage(pds.did, randomBytes(32).toString("base64url"), 1);
  const rejected = await check(2);
  assert.notEqual(rejected.status, 0);
  const unauthenticated = rejected.data.outbound.last;
  assert.equal(unauthenticated.reason, "admin-rejected");
  assert.equal(unauthenticated.adminAttempted, true);
  assert.equal(unauthenticated.adminOk, false);

  const attest = (revision, receiptId) =>
    cli.runRaw("attest", {
      host: good,
      body: {
        revision,
        receiptId,
        idempotencyKey: randomBytes(16).toString("hex"),
        emptyStock: true,
        manifestApplied: true,
        callbackCredentialApplied: true,
        restartedBeforeCheck: true,
      },
    });
  assert.notEqual((await attest(2, unauthenticated.receiptId)).status, 0);

  await stage(pds.did, pds.adminPassword, 2);
  const passed = await check(3);
  assert.equal(passed.status, 0);
  const successful = passed.data;
  assert.equal(successful.outbound.last.reason, "ok");
  assert.equal(successful.outbound.last.publicDidOk, true);
  assert.equal(successful.outbound.last.internalDidOk, true);
  assert.equal(successful.outbound.last.publicMetadataOk, true);
  assert.equal(successful.outbound.last.internalMetadataOk, true);
  assert.equal(successful.outbound.last.adminAttempted, true);
  assert.equal(successful.outbound.last.adminOk, true);
  assert.equal(successful.inbound, "unproven");
  assert.equal(successful.association, "unassociated");

  const policy = await cli.run("policy-status", { host: good });
  assert.equal(policy.current.generation, 3);
  assert.equal(policy.current.fingerprint, policy.intended.fingerprint);
  const transition = await cli.run("policy", {
    host: good,
    revision: 3,
    body: {
      expectedGeneration: 3,
      fingerprint: policy.intended.fingerprint,
    },
  });
  assert.equal(transition.policy.generation, 3);
  const wrongFingerprint =
    "0".repeat(64) === policy.intended.fingerprint
      ? "1".repeat(64)
      : "0".repeat(64);
  assert.equal(
    (
      await cli.runExpectingFailure("policy", {
        host: good,
        revision: 3,
        body: { expectedGeneration: 3, fingerprint: wrongFingerprint },
      })
    ).status,
    409,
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

  const detail = await cli.run("show", { host: good });
  assert.equal(
    detail.manifest.fingerprint,
    successful.outbound.last.manifestFingerprint,
  );
  assert.equal(detail.manifest.manifest.stagedIncomingMigration, false);
  assert.equal(detail.manifest.manifest.hostId, good);
  assert.equal(detail.manifest.manifest.outboundCredentialVersion, 3);
  assert.equal(detail.manifest.manifest.inboundCredentialVersion, 3);
  assert.equal(detail.inbound, "unproven");
  assert.notEqual((await check(2)).status, 0);
  assert.notEqual((await attest(3, unauthenticated.receiptId)).status, 0);

  const attested = await attest(3, successful.outbound.last.receiptId);
  assert.equal(attested.status, 0);
  const { attestationId } = attested.data;
  const associated = await cli.run("associate", {
    host: good,
    body: { revision: 3, attestationId, idempotencyKey: "associate" },
  });
  assert.deepEqual(associated, {
    hostId: good,
    revision: 3,
    attestationId,
    association: "associated",
    lifecycle: "disabled",
    inbound: "unproven",
    onboardingMode: "empty-stock",
    importState: "none",
  });

  const callbackAuth = adminAuthorization(inboundToken);
  const forbidden = await registryRequest(
    config.issuer,
    "/xrpc/org.hypercerts.entryway.admin.revokePdsCallback",
    {
      method: "POST",
      headers: {
        authorization: callbackAuth,
        "content-type": "application/json",
      },
      body: JSON.stringify({ hostId: good, revision: 3 }),
    },
  );
  assert.equal(forbidden.status, 401);
  const firstRevoke = await cli.run("revoke-callback", {
    host: good,
    revision: 3,
  });
  assert.deepEqual(firstRevoke, { revoked: true });
  const repeatRevoke = await cli.run("revoke-callback", {
    host: good,
    revision: 3,
  });
  assert.deepEqual(repeatRevoke, { revoked: true });
  console.log(
    "stock registry readiness: authenticated revision associated disabled; wrong DID, password and revision refused; inbound unobserved",
  );
} finally {
  await cli.close();
}

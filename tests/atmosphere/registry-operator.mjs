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
const inbound = randomBytes(32).toString("base64url"),
  outbound = randomBytes(32).toString("base64url");
const hostId = `operator-${randomBytes(6).toString("hex")}`;
const body = {
  host: {
    hostId,
    serviceDid: "did:web:operator-probe.example",
    publicUrl: "https://operator-probe.example",
    internalUrl: "https://operator-probe.internal",
    order: 1,
  },
  credentials: { outboundPassword: outbound, inboundToken: inbound },
  expectedRevision: 0,
  idempotencyKey: randomBytes(16).toString("hex"),
};
const adminCli = await openRegistryCli({
  issuer: config.issuer,
  adminPassword: config.adminPassword,
});
const wrongCli = await openRegistryCli({
  issuer: config.issuer,
  adminPassword: inbound,
});
try {
  const { activeKeyId, referencedKeyIds, ...keyStatus } =
    await adminCli.run("status");
  assert.deepEqual(keyStatus, {
    configured: true,
    ready: true,
    missingCount: 0,
  });
  assert.equal(typeof activeKeyId, "string");
  assert.equal(Array.isArray(referencedKeyIds), true);

  const first = await adminCli.run("stage", { body });
  const retry = await adminCli.run("stage", { body });
  assert.deepEqual(first, retry);
  const serialized = JSON.stringify(first);
  assert.equal(serialized.includes(inbound), false);
  assert.equal(serialized.includes(outbound), false);

  const listed = await adminCli.run("list");
  assert.equal(
    listed.hosts.some(
      (host) =>
        host.hostId === hostId &&
        host.association === "unassociated" &&
        host.lifecycle === "disabled",
    ),
    true,
  );
  assert.equal((await wrongCli.runExpectingFailure("status")).status, 401);

  const global = adminAuthorization(config.adminPassword);
  const staged = adminAuthorization(inbound);
  for (const path of [
    "/xrpc/org.hypercerts.entryway.admin.stagePdsHost",
    "/admin/pds-registry/hosts",
    "/ADMIN/PDS-REGISTRY/HOSTS",
  ]) {
    const malformedMarker = `not-json-${randomBytes(12).toString("hex")}`;
    const malformed = await registryRequest(config.issuer, path, {
      method: "POST",
      headers: { authorization: global, "content-type": "application/json" },
      body: `{invalid-${malformedMarker}`,
    });
    assert.equal(malformed.status, 400);
    const malformedResponse = await malformed.text();
    assert.equal(malformedResponse.includes(malformedMarker), false);
    assert.equal(JSON.parse(malformedResponse).error, "InvalidRequest");
  }
  const globalRecovery = await registryRequest(
    config.issuer,
    "/_operations/status",
    {
      method: "POST",
      headers: { authorization: global, "content-type": "application/json" },
      body: JSON.stringify({ resource: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" }),
    },
  );
  const stagedRecovery = await registryRequest(
    config.issuer,
    "/_operations/status",
    {
      method: "POST",
      headers: { authorization: staged, "content-type": "application/json" },
      body: JSON.stringify({ resource: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" }),
    },
  );
  assert.equal(globalRecovery.status, 200);
  assert.equal(stagedRecovery.status, 401);

  const collision = await adminCli.runExpectingFailure("stage", {
    body: {
      ...body,
      host: { ...body.host, hostId: "collision" },
      credentials: {
        ...body.credentials,
        outboundPassword: config.adminPassword,
      },
    },
  });
  assert.equal(collision.status, 409);
  console.log(
    "registry operator: status, stage, replay, collision and staged-authority refusal passed",
  );
} finally {
  await adminCli.close();
  await wrongCli.close();
}
